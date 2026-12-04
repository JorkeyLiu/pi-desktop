import type { GenerationThroughputTotals } from "@pi-desktop/shared";

/**
 * One monotonic generation-throughput sampler, shared by parent and child
 * paths so both sessions measure the identical figure.
 *
 * A sample is one settled complete provider request: the provider's full
 * output token count (pi-ai's `usage.output` already includes reasoning) over
 * that same request's monotonic dispatch-to-response-end duration
 * (`message.durationMs`). First-content timing is never used, so a buffered
 * response and a streamed one with the same tokens and total duration report
 * the same rate, and tool execution or user wait between requests is excluded.
 * Failed, aborted, and retried attempts never contribute: their callers only
 * commit a settled complete message, once.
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
   * `requestDurationMs` must be pi's monotonic request span. A missing or
   * non-positive span is not a measurement: the request is dropped rather
   * than timed from first content, which would mix timing bases.
   */
  commitRowSample(
    output: unknown,
    requestDurationMs: unknown,
  ): GenerationThroughputTotals | undefined {
    if (typeof output !== "number" || !Number.isFinite(output) || output < 0) {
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
