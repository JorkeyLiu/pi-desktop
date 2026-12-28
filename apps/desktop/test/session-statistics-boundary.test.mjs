/**
 * The statistics boundary token is captured in `api.getSession` from the
 * normalized durable answer — before the runtime merges retained live rows
 * around the page — and only on the local MAIN latest physical read. These
 * tests drive the real `getSession` with only the preload bridge stubbed.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const at = (s) => new Date(Date.UTC(2026, 9, 1) + s * 1000).toISOString();
const ok = (data) => ({ ok: true, data });

let answer;
const calls = [];
globalThis.window = {
  piDesktop: {
    invoke: async (channel, arg) => {
      calls.push({ channel, arg });
      return ok({ session: answer });
    },
  },
};

const { api } = await import("../src/lib/api.ts");

const detail = (overrides = {}) => ({
  id: "s-local",
  source: "desktop",
  messages: [
    { id: "durable-first", role: "user", content: "", createdAt: at(0) },
    { id: "a1", role: "assistant", content: "", createdAt: at(1) },
  ],
  messageStart: 4,
  hasMoreBefore: true,
  historyScope: { kind: "main" },
  ...overrides,
});

test("MAIN latest physical read captures the durable first row id as the boundary token", async () => {
  answer = detail();
  const { session } = await api.getSession("s-local", { historyScope: { kind: "main" } });
  assert.equal(session.statisticsBoundaryMessageId, "durable-first");
  assert.equal(session.statisticsReadMode, "physical");
  assert.equal(session.messageStart, 4);
});

test("empty-string first row id is captured as a present token, not absence", async () => {
  answer = detail({ messages: [{ id: "", role: "user", content: "", createdAt: at(0) }] });
  const { session } = await api.getSession("s-local", { historyScope: { kind: "main" } });
  assert.equal(session.statisticsBoundaryMessageId, "");
  assert.ok(Object.hasOwn(session, "statisticsBoundaryMessageId"));
});

test("announce-order reads never claim a physical token (request or echoed order)", async () => {
  answer = detail({ order: "announce" });
  const byEcho = await api.getSession("s-local", { historyScope: { kind: "main" } });
  assert.equal(byEcho.session.statisticsBoundaryMessageId, undefined);

  answer = detail();
  const byRequest = await api.getSession("s-local", {
    historyScope: { kind: "main" },
    announceOrder: true,
  });
  assert.equal(byRequest.session.statisticsBoundaryMessageId, undefined);
});

test("paged reads (messageBefore/messageAround) never claim this window's token", async () => {
  answer = detail();
  const paged = await api.getSession("s-local", { messageBefore: 9, historyScope: { kind: "main" } });
  assert.equal(paged.session.statisticsBoundaryMessageId, undefined);
  const around = await api.getSession("s-local", { messageAround: "a1", historyScope: { kind: "main" } });
  assert.equal(around.session.statisticsBoundaryMessageId, undefined);
});

test("delegation scope and empty pages claim nothing", async () => {
  answer = detail({ historyScope: { kind: "delegation", id: "chain-1" } });
  const delegated = await api.getSession("s-local", {
    historyScope: { kind: "delegation", id: "chain-1" },
  });
  assert.equal(delegated.session.statisticsBoundaryMessageId, undefined);

  answer = detail({ messages: [] });
  const empty = await api.getSession("s-local", { historyScope: { kind: "main" } });
  assert.equal(empty.session.statisticsBoundaryMessageId, undefined);
});

test("remote sessions never claim a token (opaque cursors, explicit legacy shape)", async () => {
  answer = detail({ id: "remote:host-1:s1", source: "remote" });
  const { session } = await api.getSession("remote:host-1:s1", { historyScope: { kind: "main" } });
  assert.equal(session.statisticsBoundaryMessageId, undefined);
});


// F2 read-mode fence ------------------------------------------------------
test("statisticsReadMode matrix: only local MAIN latest physical reads are physical", async () => {
  const cases = [
    // [label, answer overrides, options, expected mode]
    ["main latest", {}, { historyScope: { kind: "main" } }, "physical"],
    ["main echoed only", {}, undefined, "physical"],
    ["announce request", {}, { historyScope: { kind: "main" }, announceOrder: true }, "legacy"],
    ["announce echo", { order: "announce" }, { historyScope: { kind: "main" } }, "legacy"],
    ["delegation", { historyScope: { kind: "delegation", id: "c1" } }, { historyScope: { kind: "delegation", id: "c1" } }, "legacy"],
    ["before page", {}, { historyScope: { kind: "main" }, messageBefore: 9 }, "legacy"],
    ["around read", {}, { historyScope: { kind: "main" }, messageAround: "a1" }, "legacy"],
    ["remote", { id: "remote:h:s1", source: "remote" }, { historyScope: { kind: "main" } }, "legacy"],
    ["unscoped legacy transcript", { historyScope: undefined }, undefined, "legacy"],
  ];
  for (const [label, overrides, options, expected] of cases) {
    answer = detail(overrides);
    const id = overrides.id ?? "s-local";
    const { session } = await api.getSession(id, options);
    assert.equal(session.statisticsReadMode, expected, label);
    if (expected === "physical") {
      assert.equal(session.statisticsBoundaryMessageId, "durable-first", label);
    } else {
      assert.equal(session.statisticsBoundaryMessageId, undefined, label);
    }
  }
});
