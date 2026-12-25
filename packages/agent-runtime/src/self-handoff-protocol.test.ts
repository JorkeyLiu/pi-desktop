import { describe, expect, it } from "vitest";
import {
  clearSelfHandoffRequest,
  completeSelfHandoffInstall,
  gateSelfHandoffSubmission,
  nextSelfHandoffGeneration,
  recordAcceptedSelfHandoffSubmission,
  recordInvalidSelfHandoffSubmission,
  recordSelfHandoffRequest,
  type SelfHandoffProtocolState,
} from "./self-handoff-protocol.js";
import { createSubagentHandoffState } from "./subagent-handoff.js";

const NOW = 1_700_000_000_000;

function state(
  overrides: Partial<SelfHandoffProtocolState> = {},
): SelfHandoffProtocolState {
  return { ...createSubagentHandoffState(NOW), ...overrides };
}

describe("recordSelfHandoffRequest", () => {
  it("charges one unanswered request and stamps its tool-call position", () => {
    const s = state({ unanswered: 1 });
    recordSelfHandoffRequest(s, 7);
    expect(s).toMatchObject({
      requested: true,
      unanswered: 2,
      requestedAtToolCalls: 7,
    });
  });
});

describe("clearSelfHandoffRequest", () => {
  it("drops the outstanding flags but keeps the budgets charged", () => {
    const s = state({
      requested: true,
      requestedAtToolCalls: 4,
      unanswered: 2,
      failures: 1,
      noProgress: 1,
    });
    clearSelfHandoffRequest(s);
    expect(s).toMatchObject({
      requested: false,
      requestedAtToolCalls: 0,
      unanswered: 2,
      failures: 1,
      noProgress: 1,
    });
  });
});

describe("gateSelfHandoffSubmission", () => {
  it("refuses a duplicate before it ever looks at the outstanding request", () => {
    const s = state({ requested: true });
    expect(gateSelfHandoffSubmission(s, true)).toBe("already-recorded");
    // The gate is a pure read: a refusal moves no counter.
    expect(s).toEqual(state({ requested: true }));
  });

  it("refuses an unasked submission for free", () => {
    const s = state({ requested: false, failures: 2 });
    expect(gateSelfHandoffSubmission(s, false)).toBe("not-requested");
    expect(s.failures).toBe(2);
  });

  it("admits a submission against an outstanding request", () => {
    expect(gateSelfHandoffSubmission(state({ requested: true }), false)).toBe(
      "eligible",
    );
  });
});

describe("recordInvalidSelfHandoffSubmission", () => {
  it('under "retain-request" (delegate) keeps the request outstanding for a same-turn correction', () => {
    const s = state({
      requested: true,
      requestedAtToolCalls: 5,
      unanswered: 2,
      failures: 1,
    });
    recordInvalidSelfHandoffSubmission(s, "retain-request");
    expect(s).toMatchObject({
      requested: true,
      requestedAtToolCalls: 5,
      failures: 2,
      unanswered: 0,
    });
  });

  it('under "revoke-request" (main) spends the request', () => {
    const s = state({
      requested: true,
      requestedAtToolCalls: 5,
      unanswered: 2,
      failures: 1,
    });
    recordInvalidSelfHandoffSubmission(s, "revoke-request");
    expect(s).toMatchObject({
      requested: false,
      requestedAtToolCalls: 0,
      failures: 2,
      unanswered: 0,
    });
  });

  it("charges the same failure either way; only the request flag differs", () => {
    const retained = state({ requested: true, requestedAtToolCalls: 3 });
    const revoked = state({ requested: true, requestedAtToolCalls: 3 });
    recordInvalidSelfHandoffSubmission(retained, "retain-request");
    recordInvalidSelfHandoffSubmission(revoked, "revoke-request");
    expect({ ...retained, requested: true, requestedAtToolCalls: 3 }).toEqual({
      ...revoked,
      requested: true,
      requestedAtToolCalls: 3,
    });
  });
});

describe("recordAcceptedSelfHandoffSubmission", () => {
  it("closes the request and resets both failure streaks", () => {
    const s = state({
      requested: true,
      requestedAtToolCalls: 9,
      unanswered: 3,
      failures: 2,
      noProgress: 1,
      handoffs: 4,
    });
    recordAcceptedSelfHandoffSubmission(s);
    expect(s).toMatchObject({
      requested: false,
      requestedAtToolCalls: 0,
      unanswered: 0,
      failures: 0,
      // A submission alone does not settle the rollover's no-progress streak.
      noProgress: 1,
      handoffs: 4,
    });
  });
});

describe("completeSelfHandoffInstall", () => {
  it("starts a new segment, records the generation, and increments a still-crossed trigger", () => {
    const s = state({
      toolCalls: 12,
      turns: 3,
      handoffs: 1,
      requested: true,
      requestedAtToolCalls: 8,
      unanswered: 1,
      failures: 1,
      noProgress: 1,
    });
    expect(nextSelfHandoffGeneration(s)).toBe(2);
    completeSelfHandoffInstall(s, {
      generation: 2,
      now: NOW + 60_000,
      noProgress: "increment",
    });
    expect(s).toEqual({
      toolCalls: 0,
      turns: 0,
      segmentStartedAt: NOW + 60_000,
      handoffs: 2,
      requested: false,
      unanswered: 0,
      requestedAtToolCalls: 0,
      failures: 0,
      noProgress: 2,
    });
  });

  it('under "reset" (a rollover that cleared the trigger) spends the streak', () => {
    const s = state({ noProgress: 1, handoffs: 0 });
    completeSelfHandoffInstall(s, {
      generation: nextSelfHandoffGeneration(s),
      now: NOW,
      noProgress: "reset",
    });
    expect(s.noProgress).toBe(0);
    expect(s.handoffs).toBe(1);
  });

  it('under "preserve" (no threshold measurable at install) leaves the streak untouched', () => {
    const s = state({ noProgress: 1 });
    completeSelfHandoffInstall(s, {
      generation: 5,
      now: NOW,
      noProgress: "preserve",
    });
    expect(s.noProgress).toBe(1);
    expect(s.handoffs).toBe(5);
  });

  it("never caps successful rollovers", () => {
    const s = state({ handoffs: 1_000 });
    completeSelfHandoffInstall(s, {
      generation: nextSelfHandoffGeneration(s),
      now: NOW,
      noProgress: "reset",
    });
    expect(s.handoffs).toBe(1_001);
  });
});

describe("a full owner-shaped sequence", () => {
  it("request → invalid (retained) → corrected accept → install stays consistent", () => {
    const s = state();
    recordSelfHandoffRequest(s, 3);
    recordInvalidSelfHandoffSubmission(s, "retain-request");
    // The retained request still gates the correction as eligible.
    expect(gateSelfHandoffSubmission(s, false)).toBe("eligible");
    recordAcceptedSelfHandoffSubmission(s);
    expect(gateSelfHandoffSubmission(s, true)).toBe("already-recorded");
    completeSelfHandoffInstall(s, {
      generation: nextSelfHandoffGeneration(s),
      now: NOW + 1_000,
      noProgress: "reset",
    });
    expect(s.handoffs).toBe(1);
    expect(s.failures).toBe(0);
    expect(s.requested).toBe(false);
  });
});
