import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { GENERATION_THROUGHPUT_VERSION } from "@pi-desktop/shared";
import type { GenerationThroughputTotals } from "@pi-desktop/shared";

/**
 * One monotonic generation-throughput sampler, shared by parent and child
 * paths so both sessions measure the identical figure.
 *
 * It measures the generated content this client actually received, before
 * coalescing or display filtering: the first nonempty generated-content delta
 * establishes the baseline (its content is outside the increment), later
 * content deltas extend the window, and the last content delta ends it. The
 * span is monotonic first-content to last-content only: the wait for first
 * content, the done/usage/close tail, tool execution, and user wait never
 * count.
 *
 * Only deltas are content deliveries, and the raw delta text is what they
 * deliver. Text, thinking, and tool-argument deltas follow the same rule.
 * `toolcall_start` and `toolcall_end` are notification snapshots of the block
 * the SDK accumulated; they never enter the measured content, the baseline,
 * the numerator, or the clock. A start frame's arguments are kept only as
 * replay evidence: one maintained adapter (Google) emits a complete function
 * call as start(full arguments) followed by a delta carrying exactly the same
 * serialized arguments, and that single exact replay is suppressed. An empty
 * start (`{}`) is ordinary initialization, not replay evidence, so a real raw
 * `{}` delta still counts.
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
  /** Accumulated raw generated content per block index: text, thinking, tool args. */
  private readonly content = new Map<number, string>();
  /** Nonempty argument snapshot a start frame announced, per block: replay evidence only. */
  private readonly startArguments = new Map<number, string>();
  /** Blocks whose one contract-defined full-argument replay was already suppressed. */
  private readonly replayed = new Set<number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Start a new provider attempt: no content or arrival from a previous one survives. */
  resetAttempt(): void {
    this.firstContentAt = undefined;
    this.lastContentAt = undefined;
    this.arrivals = 0;
    this.baselineEstimate = 0;
    this.content.clear();
    this.startArguments.clear();
    this.replayed.clear();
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
        added = this.append(index, typeof typed.delta === "string" ? typed.delta : "");
        break;
      case "toolcall_delta": {
        const raw = typeof typed.delta === "string" ? typed.delta : "";
        // The maintained Google adapter emits one complete function call as
        // start(full arguments) then this exact serialized delta. Suppress
        // that one replay, and only that one: a repeated identical raw delta
        // afterwards is ordinary streamed content.
        const start = this.startArguments.get(index);
        if (start !== undefined && !this.replayed.has(index) && raw === start) {
          this.replayed.add(index);
          break;
        }
        added = this.append(index, raw);
        break;
      }
      case "toolcall_start": {
        // Notification snapshot, never content. Its arguments are replay
        // evidence only; an empty initialization carries none.
        const text = argumentText(toolArguments(blockAt(typed.partial, index)));
        if (text.length > 0 && text !== "{}") this.startArguments.set(index, text);
        break;
      }
      case "toolcall_end":
        // The settled snapshot is never measured nor carried into a later delta.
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
      version: GENERATION_THROUGHPUT_VERSION,
    };
  }

  private append(index: number, delta: string): boolean {
    if (delta.length === 0) return false;
    this.content.set(index, `${this.content.get(index) ?? ""}${delta}`);
    return true;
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
    return {
      tokens,
      durationMs,
      samples: 1,
      basis: "client-estimate",
      version: GENERATION_THROUGHPUT_VERSION,
    };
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
