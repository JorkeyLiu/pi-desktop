import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { GenerationThroughputTotals } from "@pi-desktop/shared";

/**
 * One monotonic generation-throughput sampler, shared by parent and child
 * paths so both sessions measure the identical figure.
 *
 * It measures the generated content this client actually received, before
 * coalescing or display filtering: the first nonempty generated-content event
 * establishes the baseline (its content is outside the increment), later
 * content extends the window, and the last content arrival ends it. The span
 * is monotonic first-content to last-content only: the wait for first
 * content, the done/usage/close tail, tool execution, and user wait never
 * count. Nonempty text, thinking, and tool-argument deltas are content; empty
 * framing events are not. A tool frame that carries arguments contributes
 * only the content not already observed, so an unchanged end frame is never
 * a second arrival.
 *
 * The numerator is a local estimate of the content received inside that same
 * window, using the repository's existing pi-ai text estimator: the estimate
 * over the accumulated content once at the end, minus the same estimate over
 * the content already present at the first arrival. Deltas are never
 * tokenized individually and added. Provider usage, output counts, and
 * reasoning fields are not read at all, so a missing or nonsensical final
 * usage cannot change the speed sample, and actually streamed thinking is
 * treated exactly like streamed text.
 *
 * A request with fewer than two content arrivals, or with no positive
 * first-to-last span, has no usable sample. Failed, aborted, and retried
 * attempts never contribute: callers only commit a settled complete message,
 * once, and every new attempt resets the observation.
 */
export class GenerationThroughputSampler {
  private tokens = 0;
  private durationMs = 0;
  private samples = 0;
  private firstContentAt: number | undefined;
  private lastContentAt: number | undefined;
  private arrivals = 0;
  private baselineEstimate = 0;
  /** Accumulated generated content per block index: text, thinking, tool args. */
  private readonly content = new Map<number, string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Start a new provider attempt: no content or arrival from a previous one survives. */
  resetAttempt(): void {
    this.firstContentAt = undefined;
    this.lastContentAt = undefined;
    this.arrivals = 0;
    this.baselineEstimate = 0;
    this.content.clear();
  }

  /**
   * Observe one raw typed assistant event, before any coalescing. Only an
   * event that actually adds generated content moves the clock; the clock
   * never moves backwards.
   */
  noteEvent(event: unknown): void {
    const typed = event as
      | {
          type?: unknown;
          delta?: unknown;
          contentIndex?: unknown;
          partial?: unknown;
          toolCall?: unknown;
        }
      | undefined;
    if (!typed || typeof typed.type !== "string") return;
    const index = typeof typed.contentIndex === "number" ? typed.contentIndex : undefined;
    if (index === undefined) return;
    let added = false;
    switch (typed.type) {
      case "text_delta":
      case "thinking_delta":
      case "toolcall_delta":
        added = this.append(index, typeof typed.delta === "string" ? typed.delta : "");
        break;
      case "toolcall_start":
        // Some providers put the whole arguments on the start frame; later
        // deltas extend it. Only content not already observed is new.
        added = this.mergeToolArguments(index, toolArguments(blockAt(typed.partial, index)));
        break;
      case "toolcall_end":
        // The end frame can carry the full arguments when no start/delta did.
        // The same arguments seen twice are one arrival, never two.
        added = this.mergeToolArguments(index, toolArguments(typed.toolCall));
        break;
      default:
        break;
    }
    if (!added) return;
    const at = this.now();
    const monotonic = this.lastContentAt === undefined ? at : Math.max(at, this.lastContentAt);
    if (this.firstContentAt === undefined) {
      this.firstContentAt = monotonic;
      this.lastContentAt = monotonic;
      this.arrivals = 1;
      // The content already present at the first arrival is the baseline; it
      // is estimated once, from the same accumulated sequence.
      this.baselineEstimate = this.estimate();
      return;
    }
    this.lastContentAt = monotonic;
    this.arrivals += 1;
  }

  /**
   * Commit one settled complete request and return its single-sample carrier
   * (`samples: 1`) for the settled row, or undefined when nothing was
   * committable. The attempt is consumed either way, so a duplicate terminal
   * event can never reuse its observation. The sampler still accumulates
   * session totals; this is the only commit core, so parent rows and child
   * totals can never diverge.
   */
  commitRowSample(): GenerationThroughputTotals | undefined {
    const sample = this.sample();
    this.resetAttempt();
    if (!sample) return undefined;
    this.tokens += sample.tokens;
    this.durationMs += sample.durationMs;
    this.samples += 1;
    return sample;
  }

  /** Commit one settled complete request's sample. Returns true when committed. */
  commitSample(): boolean {
    return this.commitRowSample() !== undefined;
  }

  /** Canonical totals, present only when a sample was committed. */
  totals(): GenerationThroughputTotals | undefined {
    if (this.samples <= 0) return undefined;
    return {
      tokens: this.tokens,
      durationMs: this.durationMs,
      samples: this.samples,
      basis: "client-estimate",
    };
  }

  private append(index: number, delta: string): boolean {
    if (delta.length === 0) return false;
    this.content.set(index, `${this.content.get(index) ?? ""}${delta}`);
    return true;
  }

  private mergeToolArguments(index: number, value: unknown): boolean {
    const text = argumentText(value);
    if (text.length === 0) return false;
    const current = this.content.get(index) ?? "";
    if (text === current) return false;
    if (text.startsWith(current)) {
      this.content.set(index, text);
      return true;
    }
    // A normalized or reparsed frame that is shorter adds no content; a
    // longer one keeps only its genuinely new tail instead of double counting.
    if (current.startsWith(text)) return false;
    if (text.length > current.length) {
      this.content.set(index, text);
      return true;
    }
    return false;
  }

  /** The existing text estimator applied once over the accumulated content. */
  private estimate(): number {
    let total = 0;
    for (const text of this.content.values()) total += estimateTextTokens(text);
    return total;
  }

  private sample(): GenerationThroughputTotals | undefined {
    if (
      this.arrivals < 2 ||
      this.firstContentAt === undefined ||
      this.lastContentAt === undefined
    ) {
      return undefined;
    }
    const durationMs = this.lastContentAt - this.firstContentAt;
    if (!Number.isFinite(durationMs) || !(durationMs > 0)) return undefined;
    const tokens = this.estimate() - this.baselineEstimate;
    // A zero difference is a legitimate estimate; a negative one cannot
    // happen because content only accumulates, but is never persisted.
    if (!Number.isFinite(tokens) || tokens < 0) return undefined;
    return { tokens, durationMs, samples: 1, basis: "client-estimate" };
  }
}

/** The content block a partial message holds at one tool-call index. */
function blockAt(partial: unknown, index: number): unknown {
  const content = (partial as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content[index] : undefined;
}

/** A block or tool call carries arguments; a bare value is already arguments. */
function toolArguments(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    "arguments" in (value as Record<string, unknown>)
  ) {
    return (value as { arguments?: unknown }).arguments;
  }
  return value;
}

/** Tool arguments as generated text, whether streamed raw or settled as an object. */
function argumentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}
