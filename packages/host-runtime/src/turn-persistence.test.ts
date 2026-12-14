import { describe, expect, it } from "vitest";
import type { UiMessage } from "@pi-desktop/shared";

import { TurnPersistence } from "./turn-persistence.js";

function row(id: string): UiMessage {
  return { id, role: "assistant", content: id, createdAt: "2026-09-18T00:00:00.000Z", status: "complete" };
}

describe("TurnPersistence", () => {
  it("writes a session's rows in order and reports nothing pending afterwards", async () => {
    const written: string[] = [];
    const persistence = new TurnPersistence({
      getHost: () => ({
        async call(_method: string, params: { message: UiMessage }) {
          written.push(params.message.id);
        },
      }),
      log: () => undefined,
    });
    const first = persistence.append({ sessionId: "s", message: row("a") });
    const second = persistence.append({ sessionId: "s", message: row("b") });
    expect(persistence.size()).toBe(2);
    await Promise.all([first, second]);
    expect(written).toEqual(["a", "b"]);
    expect(persistence.size()).toBe(0);
  });

  it("retries while host-core is unavailable and lands the row once it is back", async () => {
    let attempts = 0;
    let available = false;
    const sleeps: number[] = [];
    const persistence = new TurnPersistence({
      getHost: () => ({
        isAvailable: () => available,
        async call() {
          attempts += 1;
        },
      }),
      log: () => undefined,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) available = true;
      },
    });
    await persistence.append({ sessionId: "s", message: row("a") });
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([100, 250, 500]);
  });

  it("stamps rows with monotonic coordinates after a seed and reuses one per identity", async () => {
    const written: UiMessage[] = [];
    const persistence = new TurnPersistence({
      getHost: () => ({
        async call(_method: string, params: { message?: UiMessage }) {
          if (params.message) written.push(params.message);
        },
      }),
      log: () => undefined,
    });
    persistence.announcementAllocator.seed("s", 41);
    await persistence.append({ sessionId: "s", message: row("a") });
    await persistence.append({ sessionId: "s", message: row("b") });
    // Same identity again (a replay of "a" without a coordinate) reuses its stamp.
    await persistence.append({ sessionId: "s", message: row("a") });
    // A different, never-seeded session passes rows through with no coordinate
    // (host-core's max+1 fallback orders them) rather than minting from 1.
    await persistence.append({ sessionId: "other", message: row("c") });
    expect(written.map((message) => message.announceOrder)).toEqual([41, 42, 41, undefined]);
    // A row already carrying a durable coordinate keeps it and advances the seed.
    await persistence.append({ sessionId: "s", message: { ...row("d"), announceOrder: 99 } });
    await persistence.append({ sessionId: "s", message: row("e") });
    expect(written.at(-2)?.announceOrder).toBe(99);
    expect(written.at(-1)?.announceOrder).toBe(100);
  });

  it("passes rows through unstamped while unseeded and resumes stamping after a seed", async () => {
    const written: UiMessage[] = [];
    const persistence = new TurnPersistence({
      getHost: () => ({
        async call(_method: string, params: { message?: UiMessage }) {
          if (params.message) written.push(params.message);
        },
      }),
      log: () => undefined,
    });
    // Never seeded: no coordinate is minted (host-core's fallback orders the row).
    await persistence.append({ sessionId: "s", message: row("unseeded") });
    expect(written.at(-1)?.announceOrder).toBeUndefined();
    // A row already carrying a positive coordinate keeps it even unseeded.
    await persistence.append({ sessionId: "s", message: { ...row("durable"), announceOrder: 50 } });
    expect(written.at(-1)?.announceOrder).toBe(50);
    // After a successful seed, stamping resumes above both the seed and the replay.
    persistence.announcementAllocator.seed("s", 41);
    await persistence.append({ sessionId: "s", message: row("seeded") });
    expect(written.at(-1)?.announceOrder).toBe(51);
  });

  it("treats a duplicate message id as already written and logs other failures", async () => {
    const logs: string[] = [];
    let calls = 0;
    const persistence = new TurnPersistence({
      getHost: () => ({
        async call() {
          calls += 1;
          if (calls === 1) throw new Error("UNIQUE constraint failed: messages.id");
          throw Object.assign(new Error("bad row"), { errorCode: "INVALID_ARGUMENT" });
        },
      }),
      log: (_level, message) => logs.push(message),
    });
    await persistence.append({ sessionId: "s", message: row("dup") });
    await persistence.append({ sessionId: "s", message: row("bad") });
    expect(calls).toBe(2);
    expect(logs).toEqual(["transcript append failed"]);
  });
});
