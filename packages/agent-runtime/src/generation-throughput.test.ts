import { describe, expect, it } from "vitest";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { GENERATION_THROUGHPUT_VERSION } from "@pi-desktop/shared";
import { GenerationThroughputSampler } from "./generation-throughput.js";

function clock(times: number[]): () => number {
  let index = 0;
  return () => times[index++] ?? times[times.length - 1] ?? 0;
}

function text(delta = "x", contentIndex = 0) {
  return { type: "text_delta", delta, contentIndex };
}

function thinking(delta = "r", contentIndex = 0) {
  return { type: "thinking_delta", delta, contentIndex };
}

function toolDelta(delta: string, contentIndex = 0) {
  return { type: "toolcall_delta", delta, contentIndex };
}

function toolStart(argumentsValue: unknown, contentIndex = 0) {
  return {
    type: "toolcall_start",
    contentIndex,
    partial: { content: [{ type: "toolCall", arguments: argumentsValue }] },
  };
}

function toolEnd(argumentsValue: unknown, contentIndex = 0) {
  return {
    type: "toolcall_end",
    contentIndex,
    toolCall: { type: "toolCall", arguments: argumentsValue },
  };
}
function toolDeltaAt(delta: string, argumentsValue: unknown, contentIndex = 0) {
  return {
    type: "toolcall_delta",
    contentIndex,
    delta,
    partial: { content: [{ type: "toolCall", arguments: argumentsValue }] },
  };
}

describe("GenerationThroughputSampler", () => {
  it("estimates only the content after the first arrival", () => {
    // The first nonempty event is the baseline: its 900 characters are
    // outside the increment, so only the following 100 are estimated.
    const sampler = new GenerationThroughputSampler(clock([0, 1000]));
    sampler.noteEvent(text("a".repeat(900)));
    sampler.noteEvent(text("b".repeat(100)));
    const expected = estimateTextTokens("a".repeat(1000)) - estimateTextTokens("a".repeat(900));
    expect(sampler.commitRowSample()).toEqual({
      tokens: expected,
      durationMs: 1000,
      samples: 1,
      basis: "client-estimate",
      version: GENERATION_THROUGHPUT_VERSION,
    });
    expect(expected).toBe(28);
  });

  it("gives the same estimate for any delta split of the same content and window", () => {
    const two = new GenerationThroughputSampler(clock([0, 500]));
    two.noteEvent(text("a".repeat(90)));
    two.noteEvent(text("b".repeat(10)));

    const five = new GenerationThroughputSampler(clock([0, 100, 200, 500]));
    five.noteEvent(text("a".repeat(90)));
    five.noteEvent(text("b".repeat(3)));
    five.noteEvent(text("b".repeat(3)));
    five.noteEvent(text("b".repeat(4)));

    expect(two.commitRowSample()).toEqual(five.commitRowSample());
    expect(two.totals()?.tokens).toBe(
      estimateTextTokens("a".repeat(100)) - estimateTextTokens("a".repeat(90)),
    );
  });

  it("measures the content window only: TTFT and the done tail never move it", () => {
    const early = new GenerationThroughputSampler(clock([0, 250]));
    const late = new GenerationThroughputSampler(clock([9000, 9250]));
    for (const sampler of [early, late]) {
      sampler.noteEvent(text("a".repeat(40)));
      sampler.noteEvent(text("b".repeat(40)));
    }
    expect(early.commitRowSample()).toEqual(late.commitRowSample());
    expect(early.totals()?.durationMs).toBe(250);

    const tail = new GenerationThroughputSampler(clock([0, 250, 9000]));
    tail.noteEvent(text("a".repeat(40)));
    tail.noteEvent(text("b".repeat(40)));
    tail.noteEvent({ type: "done" });
    tail.noteEvent({ type: "text_end", contentIndex: 0 });
    expect(tail.commitRowSample()?.durationMs).toBe(250);
  });

  it("treats streamed text, thinking, and tool arguments identically", () => {
    const build = (kind: "text" | "thinking" | "tool") => {
      const sampler = new GenerationThroughputSampler(clock([0, 100]));
      const first = "a".repeat(70);
      const second = "b".repeat(70);
      if (kind === "text") {
        sampler.noteEvent(text(first));
        sampler.noteEvent(text(second));
      } else if (kind === "thinking") {
        sampler.noteEvent(thinking(first));
        sampler.noteEvent(thinking(second));
      } else {
        sampler.noteEvent(toolDelta(first));
        sampler.noteEvent(toolDelta(second));
      }
      return sampler.commitRowSample();
    };
    expect(build("thinking")).toEqual(build("text"));
    expect(build("tool")).toEqual(build("text"));
    expect(build("text")?.tokens).toBe(
      estimateTextTokens("a".repeat(140)) - estimateTextTokens("a".repeat(70)),
    );
  });

  it("counts whole tool arguments once across start and end", () => {
    const args = '{"path":"a"}';
    const unchanged = new GenerationThroughputSampler(clock([0, 100]));
    unchanged.noteEvent(toolStart(args));
    unchanged.noteEvent(toolEnd(args));
    // Framing snapshots are never content arrivals: no window at all.
    expect(unchanged.commitRowSample()).toBeUndefined();

    const extended = new GenerationThroughputSampler(clock([0, 100]));
    extended.noteEvent(toolStart('{"path":'));
    extended.noteEvent(toolEnd(args));
    expect(extended.commitRowSample()).toBeUndefined();
  });

  it("never pairs a start snapshot with its end snapshot into a window", () => {
    // The start frame carries no arguments yet, the end frame the full result:
    // one real content delivery, not two arrivals one millisecond apart.
    const sampler = new GenerationThroughputSampler(clock([0, 1]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolEnd('{"path":"a"}'));
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("rejects a complete tool call replayed as start, full delta, and end", () => {
    // Google emits one functionCall as start(full arguments),
    // delta(JSON.stringify of the same arguments), then end: the delta repeats
    // content the start snapshot already delivered, so it is not an arrival.
    const args = { path: "a" };
    const json = JSON.stringify(args);
    const sampler = new GenerationThroughputSampler(clock([0, 1, 1]));
    sampler.noteEvent(toolStart(args));
    sampler.noteEvent(toolDeltaAt(json, args));
    sampler.noteEvent(toolEnd(args));
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("keeps measuring genuine incremental tool deltas after the baseline", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 250]));
    sampler.noteEvent(toolStart('{"path":'));
    // The first real delta is the baseline, not the start snapshot.
    sampler.noteEvent(toolDeltaAt('"a"', '{"path":"a"'));
    sampler.noteEvent(toolDeltaAt('}', '{"path":"a"}'));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(estimateTextTokens('"a}"') - estimateTextTokens('"a"'));
  });

  it("does not let a state-only frame extend a real window", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 500]));
    sampler.noteEvent(toolStart('{"path":'));
    sampler.noteEvent(text("a".repeat(40)));
    sampler.noteEvent(text("b".repeat(40)));
    // The end snapshot carries arguments but never moves the clock.
    sampler.noteEvent(toolEnd('{"path":"a"}'));
    expect(sampler.commitRowSample()?.durationMs).toBe(100);
  });

  it("has no sample from one arrival, whatever the final message says", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 5000]));
    sampler.noteEvent(text("a".repeat(500)));
    sampler.noteEvent({ type: "done" });
    sampler.noteEvent({ type: "text_end", contentIndex: 0 });
    expect(sampler.commitRowSample()).toBeUndefined();
    expect(sampler.totals()).toBeUndefined();
  });

  it("ignores empty framing and empty deltas", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 10, 20, 30]));
    sampler.noteEvent({ type: "start" });
    sampler.noteEvent({ type: "text_start", contentIndex: 0 });
    sampler.noteEvent(text(""));
    sampler.noteEvent({ type: "text_end", contentIndex: 0 });
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("drops a block whose estimate never grows", () => {
    // Two one-character arrivals: the estimate is 1 at both ends, so the
    // block adds no estimated tokens and contributes neither tokens nor time.
    const sampler = new GenerationThroughputSampler(clock([0, 40]));
    sampler.noteEvent(text("a"));
    sampler.noteEvent(text("b"));
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("drops a same-clock burst because it has no span", () => {
    const sampler = new GenerationThroughputSampler(clock([7, 7, 7]));
    sampler.noteEvent(text("a"));
    sampler.noteEvent(text("b"));
    sampler.noteEvent(text("c"));
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("never leaks an attempt across a reset or a consumed commit", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 500, 700]));
    sampler.noteEvent(text("a".repeat(40)));
    sampler.noteEvent(text("b".repeat(40)));
    sampler.resetAttempt();
    sampler.noteEvent(text("c".repeat(40)));
    sampler.noteEvent(text("d".repeat(40)));
    expect(sampler.commitRowSample()?.durationMs).toBe(200);
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("accumulates committed samples with fractional spans", () => {
    const first = new GenerationThroughputSampler(clock([0, 100.25]));
    first.noteEvent(text("a".repeat(40)));
    first.noteEvent(text("b".repeat(40)));
    expect(first.commitSample()).toBe(true);
    const second = new GenerationThroughputSampler(clock([0, 200.5]));
    second.noteEvent(text("a".repeat(40)));
    second.noteEvent(text("b".repeat(40)));
    expect(second.commitSample()).toBe(true);
    expect(first.totals()).toEqual({
      tokens: estimateTextTokens("a".repeat(80)) - estimateTextTokens("a".repeat(40)),
      durationMs: 100.25,
      samples: 1,
      basis: "client-estimate",
      version: GENERATION_THROUGHPUT_VERSION,
    });
    expect(second.totals()?.durationMs).toBe(200.5);
  });

  it("counts a raw tool delta the parsed snapshot shrank away", () => {
    // A streaming JSON number is not valid until it closes: the adapter's
    // parsed snapshot can shrink to {} while the raw stream still grows.
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolDeltaAt('{"n":-3}', { n: -3 }));
    sampler.noteEvent(toolDeltaAt(".555", {}));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(
      estimateTextTokens('{"n":-3}.555') - estimateTextTokens('{"n":-3}'),
    );
  });

  it("counts a raw surrogate pair the parsed snapshot normalizes shorter", () => {
    // The parsed snapshot serializes the lone high surrogate as an escape
    // longer than the final emoji, so growth of that snapshot is not the
    // stream: the raw delta is.
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolDeltaAt('{"s":"\\uD83D', { s: "\uD83D" }));
    sampler.noteEvent(toolDeltaAt('\\uDE00"}', { s: "😀" }));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(
      estimateTextTokens('{"s":"\\uD83D\\uDE00"}') - estimateTextTokens('{"s":"\\uD83D'),
    );
  });

  it("never lets a start snapshot enter the estimate between text deltas", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(text("aaaa"));
    sampler.noteEvent(toolStart({ big: "x".repeat(100) }));
    sampler.noteEvent(text("bbbb"));
    expect(sampler.commitRowSample()?.tokens).toBe(
      estimateTextTokens("aaaabbbb") - estimateTextTokens("aaaa"),
    );
  });

  it("suppresses a replayed full function call without touching a mixed text window", () => {
    const args = { path: "a" };
    const json = JSON.stringify(args);
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(text("hello"));
    sampler.noteEvent(toolStart(args));
    sampler.noteEvent(toolDeltaAt(json, args));
    sampler.noteEvent(text(" world"));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(estimateTextTokens("hello world") - estimateTextTokens("hello"));
  });

  it("counts repeated identical raw tool deltas normally", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolDelta("ab"));
    sampler.noteEvent(toolDelta("ab"));
    expect(sampler.commitRowSample()?.tokens).toBe(
      estimateTextTokens("abab") - estimateTextTokens("ab"),
    );
  });

  it("counts a legitimate raw {} delta after an empty start", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolDelta("{}"));
    sampler.noteEvent(toolDelta("xxxxxxxx"));
    expect(sampler.commitRowSample()?.tokens).toBe(
      estimateTextTokens("{}xxxxxxxx") - estimateTextTokens("{}"),
    );
  });

  it("counts the raw delta when the shared partial snapshot is already ahead", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart({}));
    sampler.noteEvent(toolDeltaAt("a", "abc"));
    sampler.noteEvent(toolDeltaAt("bbbb", "abc"));
    expect(sampler.commitRowSample()?.tokens).toBe(
      estimateTextTokens("abbbb") - estimateTextTokens("a"),
    );
  });

  it("suppresses a full-argument replay once, then counts later identical deltas", () => {
    const args = { path: "a" };
    const json = JSON.stringify(args);
    const sampler = new GenerationThroughputSampler(clock([0, 100]));
    sampler.noteEvent(toolStart(args));
    sampler.noteEvent(toolDeltaAt(json, args));
    sampler.noteEvent(toolDeltaAt(json, args));
    sampler.noteEvent(toolDeltaAt(json, args));
    expect(sampler.commitRowSample()?.tokens).toBe(
      estimateTextTokens(json + json) - estimateTextTokens(json),
    );
  });
});
describe("per-content-block windows", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  const d = "d".repeat(40);

  it("never pairs two singleton tool blocks into a phantom window", () => {
    // The production shape: block0 delivers one raw tool delta, block1 the
    // next one a millisecond later. Each block alone has no span, so the
    // response has no sample at all.
    const sampler = new GenerationThroughputSampler(clock([1000, 1001]));
    sampler.noteEvent(toolStart({}, 0));
    sampler.noteEvent(toolDelta('{"query":"a"}', 0));
    sampler.noteEvent(toolEnd({}, 0));
    sampler.noteEvent(toolStart({}, 1));
    sampler.noteEvent(toolDelta('{"query":"b"}', 1));
    sampler.noteEvent(toolEnd({}, 1));
    expect(sampler.commitRowSample()).toBeUndefined();
    expect(sampler.totals()).toBeUndefined();
  });

  it("gives no sample for three parallel singleton tool blocks", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 1, 2]));
    for (const index of [0, 1, 2]) {
      sampler.noteEvent(toolStart({}, index));
      sampler.noteEvent(toolDelta(`{"n":${index}}`, index));
      sampler.noteEvent(toolEnd({}, index));
    }
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("gives no sample when text and a tool block each arrive once", () => {
    // A text block and a following tool block, one arrival each: two
    // different blocks cannot lend each other a span.
    const sampler = new GenerationThroughputSampler(clock([0, 500]));
    sampler.noteEvent(text("hello", 0));
    sampler.noteEvent(toolDelta('{"path":"a"}', 1));
    expect(sampler.commitRowSample()).toBeUndefined();
  });

  it("never lets a singleton block inflate a real stream's quantity or duration", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 500]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text(c, 1));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(
      estimateTextTokens(a + b) - estimateTextTokens(a),
    );
    expect(sample?.samples).toBe(1);
  });

  it("baselines each block independently and unions overlapping windows", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 50, 150]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text(c, 1));
    sampler.noteEvent(text(d, 1));
    const sample = sampler.commitRowSample();
    // No block contributes its own first-arrival content, and no block
    // inherits another block's baseline.
    expect(sample?.tokens).toBe(
      estimateTextTokens(a + b) -
        estimateTextTokens(a) +
        (estimateTextTokens(c + d) - estimateTextTokens(c)),
    );
    // [0,100] ∪ [50,150] is 150, not the 200 of a per-block sum.
    expect(sample?.durationMs).toBe(150);
    expect(sample?.samples).toBe(1);
  });

  it("counts disjoint valid windows without the gap between them", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 300, 400]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text(c, 1));
    sampler.noteEvent(text(d, 1));
    expect(sampler.commitRowSample()?.durationMs).toBe(200);
  });

  it("unions nested and touching windows", () => {
    const nested = new GenerationThroughputSampler(clock([0, 200, 50, 100]));
    nested.noteEvent(text(a, 0));
    nested.noteEvent(text(b, 0));
    nested.noteEvent(text(c, 1));
    nested.noteEvent(text(d, 1));
    expect(nested.commitRowSample()?.durationMs).toBe(200);

    const touching = new GenerationThroughputSampler(clock([0, 100, 100, 200]));
    touching.noteEvent(text(a, 0));
    touching.noteEvent(text(b, 0));
    touching.noteEvent(text(c, 1));
    touching.noteEvent(text(d, 1));
    expect(touching.commitRowSample()?.durationMs).toBe(200);
  });

  it("excludes a block with no estimated token increase from the union", () => {
    // block1 spans 50..500 but its estimate never grows ("a" then "b" are
    // both one token): it contributes neither tokens nor time.
    const sampler = new GenerationThroughputSampler(clock([0, 100, 50, 500]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text("a", 1));
    sampler.noteEvent(text("b", 1));
    const sample = sampler.commitRowSample();
    expect(sample?.durationMs).toBe(100);
    expect(sample?.tokens).toBe(
      estimateTextTokens(a + b) - estimateTextTokens(a),
    );
  });

  it("excludes a zero-span block from the union", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 50, 50]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text(c, 1));
    sampler.noteEvent(text(d, 1));
    expect(sampler.commitRowSample()?.durationMs).toBe(100);
  });

  it("commits exactly one sample for a response with several valid blocks", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 50, 150]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.noteEvent(text(c, 1));
    sampler.noteEvent(text(d, 1));
    expect(sampler.commitRowSample()?.samples).toBe(1);
    expect(sampler.totals()?.samples).toBe(1);
  });

  it("applies the same per-block rule to text, thinking, and tool deltas", () => {
    const build = (kind: "text" | "thinking" | "tool") => {
      const sampler = new GenerationThroughputSampler(clock([0, 100, 50, 150]));
      const emit = (delta: string, index: number) =>
        kind === "text"
          ? text(delta, index)
          : kind === "thinking"
            ? thinking(delta, index)
            : toolDelta(delta, index);
      sampler.noteEvent(emit(a, 0));
      sampler.noteEvent(emit(b, 0));
      sampler.noteEvent(emit(c, 1));
      sampler.noteEvent(emit(d, 1));
      return sampler.commitRowSample();
    };
    expect(build("thinking")).toEqual(build("text"));
    expect(build("tool")).toEqual(build("text"));
  });

  it("resets every block window on a new attempt", () => {
    const sampler = new GenerationThroughputSampler(clock([0, 100, 150, 250]));
    sampler.noteEvent(text(a, 0));
    sampler.noteEvent(text(b, 0));
    sampler.resetAttempt();
    sampler.noteEvent(text(c, 0));
    sampler.noteEvent(text(d, 0));
    expect(sampler.commitRowSample()?.durationMs).toBe(100);
  });
});
