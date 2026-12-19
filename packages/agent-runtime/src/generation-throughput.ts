import type { GenerationThroughputTotals } from "@pi-desktop/shared";

/**
 * One generation-throughput sampler, shared by parent and child paths so
 * both sessions measure the identical figure.
 *
 * A sample is one settled complete provider request: the provider's full
 * output token count (pi-ai's `usage.output` already includes reasoning, so
 * reasoning is never added a second time) over that same request's full
 * monotonic duration from actual model invocation — before any first
 * content — to response completion (`message.durationMs`, set by pi-ai from
 * stream creation). First-content timing is never used, and stream chunks
 * are never observed, so a buffered response, many deltas, and one delta
 * with the same tokens and total duration report the same rate; tool
 * execution and user wait between requests belong to no request span.
 * Failed, aborted, and retried attempts never contribute: their callers
 * only commit a settled complete message, once. No local token estimate is
 * ever substituted for a missing provider count or span, and the count
 * itself must be the provider's raw nonnegative integer report — the
 * rounded/clamped display normalization in `usageFromPi` never feeds this
 * sampler.
 */
export class GenerationThroughputSampler {
  private tokens = 0;
  private durationMs = 0;
  private samples = 0;

  /**
   * Commit one settled complete request and return its single-sample carrier
   * (`samples: 1`) for the settled row, or undefined when nothing was
   * committable. The sampler still accumulates session totals; this is the
   * only commit core, so parent rows and child totals can never diverge.
   *
   * `output` must be the provider's raw reported count: only a nonnegative
   * integer qualifies. Missing, NaN, negative, fractional, and infinite
   * counts are dropped — never rounded or clamped into a sample the
   * provider never reported. A genuinely reported zero still commits.
   *
   * `requestDurationMs` must be pi's monotonic request span. A missing or
   * non-positive span is not a measurement: the request is dropped rather
   * than timed from first content or local clocks, which would mix bases.
   */
  commitRowSample(
    output: unknown,
    requestDurationMs: unknown,
  ): GenerationThroughputTotals | undefined {
    if (
      typeof output !== "number" ||
      !Number.isInteger(output) ||
      output < 0
    ) {
      return undefined;
    }
    if (
      typeof requestDurationMs !== "number" ||
      !Number.isFinite(requestDurationMs) ||
      !(requestDurationMs > 0)
    ) {
      return undefined;
    }
    this.tokens += output;
    this.durationMs += requestDurationMs;
    this.samples += 1;
    return {
      tokens: output,
      durationMs: requestDurationMs,
      samples: 1,
      basis: "request",
    };
  }

  /**
   * Commit one settled complete request's sample. Returns true when a sample
   * was committed.
   */
  commitSample(output: unknown, requestDurationMs: unknown): boolean {
    return this.commitRowSample(output, requestDurationMs) !== undefined;
  }

  /** Canonical totals, present only when a sample was committed. */
  totals(): GenerationThroughputTotals | undefined {
    if (this.samples <= 0) return undefined;
    return {
      tokens: this.tokens,
      durationMs: this.durationMs,
      samples: this.samples,
      basis: "request",
    };
  }
}
