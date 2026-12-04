import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { GENERATION_THROUGHPUT_VERSION } from "@pi-desktop/shared";
import type { GenerationThroughputTotals } from "@pi-desktop/shared";

/** One content block's observation inside a single provider attempt. */
type BlockObservation = {
  /** Accumulated raw generated content: text, thinking, tool arguments. */
  content: string;
  /** Raw content arrivals in this block. */
  arrivals: number;
  /** Clock reading of the first arrival; the block window opens here. */
  firstAt: number;
  /** Clock reading of the latest arrival; the block window closes here. */
  lastAt: number;
  /** Estimate over the content already present at the first arrival. */
  baselineEstimate: number;
  /** Nonempty argument snapshot a start frame announced; replay evidence only. */
  startArguments?: string;
  /** Whether this block's one contract-defined full-argument replay was suppressed. */
  replayed: boolean;
};

/**
 * One monotonic generation-throughput sampler, shared by parent and child
 * paths so both sessions measure the identical figure.
 *
 * It measures the generated content this client actually received, before
 * coalescing or display filtering, as one window PER CONTENT BLOCK
 * (`contentIndex`). A block's first true delta establishes that block's own
 * excluded baseline and opens its window; later true deltas extend the same
 * block's window and grow the same accumulated sequence. Blocks are never
 * combined: no block inherits another block's baseline, and no block lends
 * another block a span. A block that arrives once, spans no positive time, or
 * whose estimate never grows contributes neither tokens nor time.
 *
 * The numerator is a local estimate of the content received inside each
 * valid block's window, using the repository's existing pi-ai text
 * estimator: the estimate over the block's accumulated content once at the
 * end, minus the same estimate over the content already present at that
 * block's first arrival. Deltas are never tokenized individually and added.
 *
 * The duration is the union of the valid blocks' `[first, last]` intervals:
 * overlapping windows count once, gaps between disjoint windows count never,
 * and time that belongs only to an invalid block is excluded. One response
 * commits at most one sample (`samples: 1`) when at least one block is valid,
 * so a response's rate is its summed block estimates over that union.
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
 * Provider usage, output counts, and reasoning fields are not read at all, so
 * a missing or nonsensical final usage cannot change the speed sample, and
 * actually streamed thinking is treated exactly like streamed text.
 *
 * Failed, aborted, and retried attempts never contribute: callers only commit
 * a settled complete message, once, and every new attempt resets the
 * observation.
 */
export class GenerationThroughputSampler {
  private tokens = 0;
  private durationMs = 0;
  private samples = 0;
  private readonly blocks = new Map<number, BlockObservation>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Start a new provider attempt: no block window from a previous one survives. */
  resetAttempt(): void {
    this.blocks.clear();
  }

  /**
   * Observe one raw typed assistant event, before any coalescing. Only an
   * event that actually adds generated content moves its block's clock; a
   * block's clock never moves backwards.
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
        const block = this.blocks.get(index);
        const start = block?.startArguments;
        if (start !== undefined && block !== undefined && !block.replayed && raw === start) {
          block.replayed = true;
          break;
        }
        added = this.append(index, raw);
        break;
      }
      case "toolcall_start": {
        // Notification snapshot, never content. Its arguments are replay
        // evidence only; an empty initialization carries none.
        const text = argumentText(toolArguments(blockAt(typed.partial, index)));
        if (text.length > 0 && text !== "{}") this.block(index).startArguments = text;
        break;
      }
      case "toolcall_end":
        // The settled snapshot is never measured nor carried into a later delta.
        break;
      default:
        break;
    }
    if (!added) return;
    const block = this.blocks.get(index);
    if (!block) return;
    const at = this.now();
    if (block.arrivals === 0) {
      block.firstAt = at;
      block.lastAt = at;
      block.arrivals = 1;
      // The content already present at this block's first arrival is its
      // baseline; it is estimated once, from the same accumulated sequence.
      block.baselineEstimate = estimateTextTokens(block.content);
      return;
    }
    block.lastAt = Math.max(at, block.lastAt);
    block.arrivals += 1;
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

  private block(index: number): BlockObservation {
    let block = this.blocks.get(index);
    if (!block) {
      block = {
        content: "",
        arrivals: 0,
        firstAt: 0,
        lastAt: 0,
        baselineEstimate: 0,
        replayed: false,
      };
      this.blocks.set(index, block);
    }
    return block;
  }

  private append(index: number, delta: string): boolean {
    if (delta.length === 0) return false;
    const block = this.block(index);
    block.content = `${block.content}${delta}`;
    return true;
  }

  private sample(): GenerationThroughputTotals | undefined {
    let tokens = 0;
    const intervals: Array<[number, number]> = [];
    for (const block of this.blocks.values()) {
      if (block.arrivals < 2) continue;
      const span = block.lastAt - block.firstAt;
      if (!Number.isFinite(span) || !(span > 0)) continue;
      const estimate = estimateTextTokens(block.content) - block.baselineEstimate;
      // A block that adds no estimated tokens is not a measurement: it
      // contributes neither its tokens nor its time to the response.
      if (!Number.isFinite(estimate) || !(estimate > 0)) continue;
      tokens += estimate;
      intervals.push([block.firstAt, block.lastAt]);
    }
    if (intervals.length === 0) return undefined;
    const durationMs = unionLength(intervals);
    if (!Number.isFinite(durationMs) || !(durationMs > 0)) return undefined;
    return {
      tokens,
      durationMs,
      samples: 1,
      basis: "client-estimate",
      version: GENERATION_THROUGHPUT_VERSION,
    };
  }
}

/** Total covered length of the given closed intervals; overlaps count once. */
function unionLength(intervals: ReadonlyArray<readonly [number, number]>): number {
  const sorted = [...intervals].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let [start, end] = sorted[0];
  let total = 0;
  for (const [nextStart, nextEnd] of sorted.slice(1)) {
    if (nextStart <= end) {
      end = Math.max(end, nextEnd);
      continue;
    }
    total += end - start;
    start = nextStart;
    end = nextEnd;
  }
  return total + (end - start);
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
