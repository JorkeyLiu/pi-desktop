import { describe, expect, it } from "vitest";
import { GenerationThroughputSampler } from "./generation-throughput.js";

describe("GenerationThroughputSampler", () => {
  it("counts full settled output, hidden reasoning included, over the complete request span", () => {
    const sampler = new GenerationThroughputSampler();
    // 134 provider output tokens include 66 reasoning tokens that never
    // streamed as deltas; 1350.8 ms is the whole request, dispatch to end.
    expect(sampler.commitRowSample(134, 1350.8)).toEqual({
      tokens: 134,
      durationMs: 1350.8,
      samples: 1,
      basis: "request",
    });
    expect(sampler.totals()).toEqual({
      tokens: 134,
      durationMs: 1350.8,
      samples: 1,
      basis: "request",
    });
  });

  it("reports the same totals for one buffered response and many streamed deltas", () => {
    const buffered = new GenerationThroughputSampler();
    const streamed = new GenerationThroughputSampler();
    // The sampler never sees deltas: only the settled request figures count,
    // so a response that arrived in one frame cannot outrun a streamed one.
    expect(buffered.commitRowSample(134, 1350.8)).toEqual(
      streamed.commitRowSample(134, 1350.8),
    );
    expect(buffered.totals()).toEqual(streamed.totals());
  });

  it("sums request spans only, excluding tool execution between requests", () => {
    const sampler = new GenerationThroughputSampler();
    expect(sampler.commitSample(20, 400)).toBe(true);
    // Tool I/O between requests has no request span and is never sampled.
    expect(sampler.commitSample(30, 600.5)).toBe(true);
    expect(sampler.totals()).toEqual({
      tokens: 50,
      durationMs: 1000.5,
      samples: 2,
      basis: "request",
    });
  });

  it("commits a tool-call-only response over its full request span", () => {
    const sampler = new GenerationThroughputSampler();
    // A whole tool call in one frame, with arguments, is still one request:
    // its span runs dispatch to response end, not to the first frame.
    expect(sampler.commitSample(12, 500)).toBe(true);
    expect(sampler.totals()).toEqual({
      tokens: 12,
      durationMs: 500,
      samples: 1,
      basis: "request",
    });
  });

  it("keeps a real provider zero over a positive request", () => {
    const sampler = new GenerationThroughputSampler();
    expect(sampler.commitSample(0, 40)).toBe(true);
    expect(sampler.totals()).toEqual({
      tokens: 0,
      durationMs: 40,
      samples: 1,
      basis: "request",
    });
  });

  it("drops a request with no reliable span or no usable output", () => {
    const sampler = new GenerationThroughputSampler();
    expect(sampler.commitSample(undefined, 1000)).toBe(false);
    expect(sampler.commitSample(-1, 1000)).toBe(false);
    expect(sampler.commitSample(Number.NaN, 1000)).toBe(false);
    expect(sampler.commitSample(10, undefined)).toBe(false);
    expect(sampler.commitSample(10, 0)).toBe(false);
    expect(sampler.commitSample(10, -5)).toBe(false);
    expect(sampler.commitSample(10, Number.NaN)).toBe(false);
    expect(sampler.commitSample(10, Number.POSITIVE_INFINITY)).toBe(false);
    expect(sampler.totals()).toBeUndefined();
  });

  it("accumulates settled requests additively with fractional spans", () => {
    const sampler = new GenerationThroughputSampler();
    expect(sampler.commitSample(10, 100.25)).toBe(true);
    expect(sampler.commitSample(20, 200.5)).toBe(true);
    expect(sampler.totals()).toEqual({
      tokens: 30,
      durationMs: 300.75,
      samples: 2,
      basis: "request",
    });
  });
});
