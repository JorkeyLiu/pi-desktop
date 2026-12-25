// Behavior regression for the scoped-history suite's fork assertion
// (`assertForkCarriesSource` in ./scoped-fork-comparison.mjs, reused by
// scripts/e2e-scoped-history-real-host.mjs). Pure Node, no Host/Electron:
// a faithful UiMessage-level fork clone (every row id and callId/
// toolCallId consistently reminted, parent refs left literal — the
// `clone_records_for_fork` whitelist) must pass, and each data-loss
// mutation must fail. Run: node --test scripts/e2e/scoped-fork-comparison.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import {
  FACTS_ROUNDTRIP_TOKEN,
  FACTS_SESSION,
  structuralFactsMessages,
} from "./child-facts-fixture.mjs";
import { assertForkCarriesSource } from "./scoped-fork-comparison.mjs";

const TOKEN_BODY = `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body`;

/** Faithful fork clone at the UiMessage level: remint row ids and
 * callId/toolCallId values consistently (first-appearance), remap
 * modelSystem links through the row map, leave parent refs literal. */
function faithfulForkClone(messages) {
  const idMap = new Map(messages.map((m, i) => [m.id, `fork-row-${i}`]));
  const toolMap = new Map();
  const remint = (id) => {
    if (!toolMap.has(id)) toolMap.set(id, `fork-tool-${toolMap.size}`);
    return toolMap.get(id);
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, v] of Object.entries(value)) {
        out[key] =
          (key === "callId" || key === "toolCallId") && typeof v === "string"
            ? remint(v)
            : walk(v);
      }
      return out;
    }
    return value;
  };
  return messages.map((m) => {
    const row = walk(structuredClone(m));
    row.id = idMap.get(m.id);
    if (row.modelSystem) {
      for (const key of ["beforeMessageId", "afterMessageId"]) {
        if (typeof row.modelSystem[key] === "string") {
          row.modelSystem[key] = idMap.get(row.modelSystem[key]) ?? row.modelSystem[key];
        }
      }
    }
    return row;
  });
}

function compare(forkRows) {
  return assertForkCarriesSource({
    sourceRows: structuralFactsMessages(),
    forkRows,
    sourceCompactions: [],
    forkCompactions: [],
    sourceSessionId: FACTS_SESSION,
    forkSessionId: "fork-session-1",
    tokenBody: TOKEN_BODY,
  });
}

test("faithful remint passes full canonical equality and records evidence", () => {
  const evidence = compare(faithfulForkClone(structuralFactsMessages()));
  assert.equal(evidence.rows, 525);
  assert.equal(evidence.messageIdsReminted, 525);
  assert.equal(evidence.toolCallIdsReminted, 6);
  assert.deepEqual(
    { ...evidence.tokenRow, forkId: "<reminted>" },
    { sourceIndex: 262, sourceId: "f-c-fill-250", forkId: "<reminted>", bodyMatches: true },
  );
  assert.notEqual(evidence.tokenRow.forkId, evidence.tokenRow.sourceId);
  assert.equal(evidence.attachmentRow.sourceId, "f-c-attach");
  assert.notEqual(evidence.attachmentRow.forkId, evidence.attachmentRow.sourceId);
});

test("dropped row fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  fork.splice(5, 1);
  assert.throws(() => compare(fork), /fork copies every physical row/);
});

test("altered omitted-child body fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  fork.find((row) => row.content.includes(FACTS_ROUNDTRIP_TOKEN)).content = "tampered body";
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping at row 262/);
});

test("dropped attachment fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  fork.find((row) => (row.attachments ?? []).length > 0).attachments = [];
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping at row 10/);
});

test("split tool-call pairing fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  // The dup fixture tasks share one source call id, hence one fork id
  // in a faithful clone; giving the second its own id breaks pairing.
  const byCall = new Map();
  for (const row of fork) {
    if (row.toolCallId) byCall.set(row.toolCallId, [...(byCall.get(row.toolCallId) ?? []), row]);
  }
  const shared = [...byCall.values()].find((group) => group.length > 1);
  assert(shared, "faithful clone keeps the duplicated call paired");
  shared[1].toolCallId = "fork-tool-extra";
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping/);
});
