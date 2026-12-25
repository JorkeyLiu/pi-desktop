import { describe, expect, it } from "vitest";
import { decideIdleBoundary } from "./idle-boundary.js";

/**
 * The shared idle-boundary core is a pure truth table over two booleans:
 * executable admitted input wins continuation; otherwise an existing
 * delegation boundary is resolved by the caller's mechanism; otherwise
 * the run completes. The decision itself performs no callback, claim,
 * wait, or model selection — those stay outside (see the legacy-oracle
 * characterization in runtime.test.ts / subagent.test.ts).
 */
describe("decideIdleBoundary", () => {
  it("continues when executable input exists, regardless of delegation boundary", () => {
    expect(decideIdleBoundary({ hasExecutableInput: true, canResolveDelegations: true })).toBe("continue");
    expect(decideIdleBoundary({ hasExecutableInput: true, canResolveDelegations: false })).toBe("continue");
  });

  it("resolves delegations when there is no executable input but a boundary exists", () => {
    expect(decideIdleBoundary({ hasExecutableInput: false, canResolveDelegations: true })).toBe("resolve-delegations");
  });

  it("completes when neither input nor delegation boundary exists", () => {
    expect(decideIdleBoundary({ hasExecutableInput: false, canResolveDelegations: false })).toBe("complete");
  });

  it("is pure: same inputs always yield the same decision, inputs unmutated", () => {
    const input = { hasExecutableInput: false, canResolveDelegations: true };
    const frozen = Object.freeze({ ...input });
    expect(decideIdleBoundary(frozen)).toBe("resolve-delegations");
    expect(decideIdleBoundary(frozen)).toBe("resolve-delegations");
    expect(frozen).toEqual(input);
    expect(decideIdleBoundary({ hasExecutableInput: true, canResolveDelegations: true })).toBe(
      decideIdleBoundary({ hasExecutableInput: true, canResolveDelegations: true }),
    );
  });
});
