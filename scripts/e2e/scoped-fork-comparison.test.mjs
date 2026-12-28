// Behavior regression for the scoped-history suite's fork assertion
// (`assertForkCarriesSource` in ./scoped-fork-comparison.mjs, reused by
// scripts/e2e-scoped-history-real-host.mjs). Pure Node, no Host/Electron:
// a faithful UiMessage-level fork clone (every row id and callId/
// toolCallId consistently reminted, LOCAL parent refs remapped onto
// the fork producer id, EXTERNAL parent refs left literal — the
// `clone_records_for_fork` whitelist) must pass, and each data-loss
// mutation (stale leak, wrong-producer rewiring, producer aliasing,
// external rewiring, dropped parent) must fail.
// Run: node --test scripts/e2e/scoped-fork-comparison.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import {
  FACTS_ROUNDTRIP_TOKEN,
  FACTS_SESSION,
  structuralFactsMessages,
} from "./child-facts-fixture.mjs";
import { assertForkCarriesSource } from "./scoped-fork-comparison.mjs";

const TOKEN_BODY = `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body`;

/** Mirrors the host `clone_records_for_fork` tool-id decisions on a
 * source row set: producer ids are the callId/toolCallId strings;
 * a parent ref remaps only when it is in that producer set. */
function hostForkToolMaps(messages) {
  const producers = new Set();
  const scan = (value) => {
    if (Array.isArray(value)) return value.forEach(scan);
    if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if ((key === "callId" || key === "toolCallId") && typeof v === "string") producers.add(v);
        else scan(v);
      }
    }
  };
  messages.forEach(scan);
  const toolMap = new Map();
  const remint = (id) => {
    if (!toolMap.has(id)) toolMap.set(id, `fork-tool-${toolMap.size}`);
    return toolMap.get(id);
  };
  for (const id of producers) remint(id);
  return { producers, toolMap, remint };
}

/** Faithful fork clone at the UiMessage level: remint row ids and
 * callId/toolCallId values consistently (first-appearance), remap
 * modelSystem links through the row map, remap LOCAL parent refs
 * onto the fork producer id, leave EXTERNAL parent refs literal. */
function faithfulForkClone(messages) {
  const idMap = new Map(messages.map((m, i) => [m.id, `fork-row-${i}`]));
  const { producers, toolMap, remint } = hostForkToolMaps(messages);
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, v] of Object.entries(value)) {
        out[key] =
          (key === "callId" || key === "toolCallId") && typeof v === "string"
            ? remint(v)
            : (key === "parentToolCallId" || key === "nestedParentToolCallId") &&
                typeof v === "string" &&
                producers.has(v)
              ? toolMap.get(v)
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
  // Exact one-to-one correspondence: 6 producers, each reminted, none aliased.
  assert.deepEqual(
    evidence.toolCallCorrespondence.map((entry) => entry.sourceId),
    ["call-main", "f-read-1", "call-nested", "call-legacy", "f-read-legacy", "call-dup"],
  );
  assert.equal(new Set(evidence.toolCallCorrespondence.map((entry) => entry.forkId)).size, 6);
  for (const { sourceId, forkId } of evidence.toolCallCorrespondence) {
    assert.notEqual(forkId, sourceId, `producer ${sourceId} is reminted, not reused`);
  }
  // 518 local parentToolCallId + 1 local nestedParentToolCallId remap;
  // the single external parent (`call-missing`, f-orphan) stays literal.
  assert.equal(evidence.parentToolCallIdsRemapped, 519);
  const external = evidence.parentRefs.filter((ref) => ref.kind === "external-literal");
  assert.deepEqual(external, [
    {
      rowIndex: 523,
      sourceRowId: "f-orphan",
      key: "parentToolCallId",
      sourceParent: "call-missing",
      forkParent: "call-missing",
      kind: "external-literal",
    },
  ]);
  const nested = evidence.parentRefs.find((ref) => ref.key === "nestedParentToolCallId");
  assert.equal(nested.sourceRowId, "f-n-2");
  assert.equal(nested.sourceParent, "call-main");
  assert.equal(nested.kind, "local-remapped");
  assert.notEqual(nested.forkParent, "call-main");
  // Row 2 is the row the real host failed on (`f-c-blank`): local parent remapped.
  const row2 = evidence.parentRefs.find((ref) => ref.rowIndex === 2);
  assert.equal(row2.sourceRowId, "f-c-blank");
  assert.equal(row2.kind, "local-remapped");
  assert.notEqual(row2.forkParent, "call-main");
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

test("stale source parent id leaked into the fork fails (local parent must remap)", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  // Row 2 (`f-c-blank`): a fork that leaves the local parent literal is
  // the pre-remap-host shape; the oracle must reject it, not accept it.
  assert.equal(fork[2].id, "fork-row-2");
  fork[2].parentToolCallId = "call-main";
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping at row 2/);
});

test("local parent rewired onto the wrong fork producer fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  const evidence = compare(faithfulForkClone(structuralFactsMessages()));
  const mainFork = evidence.toolCallCorrespondence.find((e) => e.sourceId === "call-main").forkId;
  const nestedFork = evidence.toolCallCorrespondence.find((e) => e.sourceId === "call-nested").forkId;
  assert.notEqual(mainFork, nestedFork);
  // Row 2's parent is call-main; rewiring it to call-nested's fork id
  // must fail even though the id is a real fork producer id.
  fork[2].parentToolCallId = nestedFork;
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping at row 2/);
});

test("producer aliasing (two source calls -> one fork id) fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  const evidence = compare(faithfulForkClone(structuralFactsMessages()));
  const mainFork = evidence.toolCallCorrespondence.find((e) => e.sourceId === "call-main").forkId;
  // Every call-nested producer occurrence becomes call-main's fork id:
  // two distinct source producers now share one fork id.
  for (const row of fork) {
    if (row.toolCallId === evidence.toolCallCorrespondence.find((e) => e.sourceId === "call-nested").forkId) {
      row.toolCallId = mainFork;
    }
  }
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping/);
});

test("producer id reused verbatim (no remint) fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  const taskRow = fork.find((row) => row.toolName === "Task" && row.parentToolCallId === undefined);
  taskRow.toolCallId = "call-main";
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping/);
});

test("external parent rewritten to a fork producer id fails (must stay literal)", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  const orphan = fork.find((row) => row.parentToolCallId === "call-missing");
  assert(orphan, "faithful clone keeps the external parent literal");
  orphan.parentToolCallId = fork.find((row) => row.toolCallId)?.toolCallId;
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping/);
});

test("dropped local parent ref fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  delete fork[2].parentToolCallId;
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping at row 2/);
});

test("nested local parent left stale fails", () => {
  const fork = faithfulForkClone(structuralFactsMessages());
  const nested = fork.find((row) => row.nestedParentToolCallId !== undefined);
  assert(nested, "faithful clone carries the nested parent ref");
  nested.nestedParentToolCallId = "call-main";
  assert.throws(() => compare(fork), /fork transcript differs from source under remapping/);
});
