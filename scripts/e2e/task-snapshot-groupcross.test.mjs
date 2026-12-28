// Pure tests for the task-snapshot group-cross model: writer-trigger residue
// edges, schema-1 pair classification, exact effective-state checks
// (identity, duplicates, ordinary rows), latency stats, minimal CLI.
// No host, no Electron, no filesystem.
// Run: node --test scripts/e2e/task-snapshot-groupcross.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  FOLD_FLOOR_BYTES,
  GLOBAL_SNAPSHOT_LOCK_NAME,
  HISTORICAL_SCAN_CEILING_BYTES,
  MIB,
  STAGE_MARKER_SUFFIX,
  checkEffective,
  classifyLine,
  evaluateBound,
  latencyStats,
  maxResidueDeadBytes,
  pairKey,
  parseArgs,
  workerStageLeftovers,
  writerTriggerFires,
} from "./task-snapshot-groupcross-model.mjs";

test("workerStageLeftovers: flags this session's stage temp/marker only", () => {
  const sid = "sess-1";
  const unique = `${sid}.snapshots.tmp.tmp4242-7-123456789`;
  const names = [
    GLOBAL_SNAPSHOT_LOCK_NAME,
    `${sid}.snapshots.jsonl`,
    `${sid}.owner.jsonl`,
    `${sid}.pack.jsonl`,
    "other.snapshots.tmp",
    "other.snapshots.tmp.tmp99-1-222",
    "other.snapshots.tmp.tmp99-1-222.stage-lock",
    unique,
    `${unique}${STAGE_MARKER_SUFFIX}`,
    `${sid}.snapshots.tmp`,
  ];
  assert.deepEqual(workerStageLeftovers(names, sid), [
    `${sid}.snapshots.tmp`,
    unique,
    `${unique}${STAGE_MARKER_SUFFIX}`,
  ]);
  assert.deepEqual(workerStageLeftovers([], sid), []);
  assert.deepEqual(workerStageLeftovers([GLOBAL_SNAPSHOT_LOCK_NAME, `${sid}.snapshots.jsonl`], sid), []);
  assert.deepEqual(workerStageLeftovers(names, ""), []);
});

const sha16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const textOf = (row) => row.toolResult?.content?.[0]?.text ?? row.content ?? "";

test("writerTriggerFires: exact edges of dead>=8MiB && dead*2>=live", () => {
  const floor = FOLD_FLOOR_BYTES;
  assert.equal(floor, 8 * MIB);
  // Below floor: never fires, however large live is.
  assert.equal(writerTriggerFires(1, floor - 1), false);
  assert.equal(writerTriggerFires(0, floor - 1), false);
  // At floor, fires iff dead*2 >= live.
  assert.equal(writerTriggerFires(floor * 2, floor), true); // 2*dead == live
  assert.equal(writerTriggerFires(floor * 2 + 1, floor), false); // 2*dead < live
  assert.equal(writerTriggerFires(floor * 2 - 1, floor), true);
  // Above floor but below half live: no fire.
  assert.equal(writerTriggerFires(100 * MIB, 49 * MIB), false);
  assert.equal(writerTriggerFires(100 * MIB, 50 * MIB), true);
});

test("maxResidueDeadBytes: largest residue satisfying the negated trigger", () => {
  for (const live of [0, 1, 8 * MIB, 32 * MIB, 38_000_000, 100 * MIB]) {
    const max = maxResidueDeadBytes(live);
    assert.equal(writerTriggerFires(live, max), false, `live=${live} max=${max} must not fire`);
    assert.equal(writerTriggerFires(live, max + 1), true, `live=${live} max+1 must fire`);
  }
  // Scenario scale: ~38MiB live permits just under ~19MiB residue. At the
  // seeded ~37.9MB live that is far below the unfixed ~131MB dead.
  assert.ok(maxResidueDeadBytes(37_878_864) < 20 * MIB);
  assert.ok(maxResidueDeadBytes(37_878_864) > 18 * MIB);
});

test("evaluateBound: residue + clean parse/schema + complete pairs all required", () => {
  const base = { bytes: 100, liveBytesTotal: 40 * MIB, deadBytesTotal: 0, parseErrors: 0, schemaErrors: [], distinctPairs: 32, expectedPairs: 32 };
  assert.equal(evaluateBound(base).bounded, true);
  // Unfixed baseline shape.
  assert.equal(evaluateBound({ ...base, liveBytesTotal: 37_879_094, deadBytesTotal: 131_299_336 }).bounded, false);
  // Residue at exactly half live with >8MiB dead fires -> unbounded.
  assert.equal(evaluateBound({ ...base, deadBytesTotal: 20 * MIB }).bounded, false);
  // Just under half live -> bounded residue.
  assert.equal(evaluateBound({ ...base, deadBytesTotal: 20 * MIB - 1 }).bounded, true);
  // Parse/schema dirtiness or missing pairs void it even at zero residue.
  assert.equal(evaluateBound({ ...base, parseErrors: 1 }).bounded, false);
  assert.equal(evaluateBound({ ...base, schemaErrors: ["schema=2"] }).bounded, false);
  assert.equal(evaluateBound({ ...base, distinctPairs: 31 }).bounded, false);
});

const line = (overrides = {}) => ({
  schema: 1,
  sessionId: "sess-1",
  saved_at: "2026-01-01T00:00:00.000Z",
  callId: "task-0",
  delegationId: "del-0",
  message: {
    blocks: [{
      type: "tool_call", callId: "task-0",
      result: { details: { delegationId: "del-0", status: "completed" } },
    }],
  },
  ...overrides,
});

test("classifyLine: schema-1, session, pair contract", () => {
  const pairs = new Set([pairKey("task-0", "del-0")]);
  const ok = classifyLine(line(), "sess-1", pairs);
  assert.equal(ok.error, undefined);
  assert.equal(ok.key, pairKey("task-0", "del-0"));
  assert.equal(ok.status, "completed");
  assert.match(classifyLine(line({ schema: 2 }), "sess-1", pairs).error, /schema=2/);
  assert.match(classifyLine(line({ sessionId: "other" }), "sess-1", pairs).error, /sessionId=other/);
  assert.match(classifyLine(line({ callId: "task-9" }), "sess-1", pairs).error, /top-level pair mismatch/);
  const unknown = line({ callId: "task-9", delegationId: "del-9" });
  unknown.message.blocks[0].callId = "task-9";
  unknown.message.blocks[0].result.details.delegationId = "del-9";
  assert.match(classifyLine(unknown, "sess-1", pairs).error, /unknown pair/);
  const noPair = line();
  delete noPair.message.blocks[0].result.details.delegationId;
  assert.match(classifyLine(noPair, "sess-1", pairs).error, /missing pair/);
});

function taskRow(overrides = {}) {
  const text = "FINAL text " + "x".repeat(10);
  return {
    text,
    row: {
      id: "task-0", role: "tool", toolCallId: "task-0",
      toolResult: {
        content: [{ type: "text", text }],
        details: {
          delegationId: "del-0", status: "completed", result: "REPORT",
          handoffCheckpoint: { generation: 3, summary: "SUM" },
        },
      },
      ...overrides,
    },
    exp: {
      id: "task-0", callId: "task-0", delegationId: "del-0", status: "completed",
      gen: 3, checkpointSummary: "SUM", resultField: "REPORT",
      textLen: text.length, textSha16: sha16(text), marker: "FINAL",
    },
  };
}

test("checkEffective: exact pass, identity/status/result/checkpoint/text mismatches, duplicates, ordinary", () => {
  const { row, exp } = taskRow();
  const ordinary = [{ id: "u1", role: "user", text: "hello" }];
  const good = { session: { messages: [row, { id: "u1", role: "user", content: "hello" }] } };
  assert.equal(checkEffective(good, { tasks: [exp], ordinary, textOf, sha16 }).pass, true);

  const wrongCall = taskRow({ toolCallId: "task-9" });
  assert.match(checkEffective({ session: { messages: [wrongCall.row] } },
    { tasks: [exp], ordinary: [], textOf, sha16 }).failures.join(" "), /toolCallId/);

  const wrongGen = taskRow();
  wrongGen.row.toolResult.details.handoffCheckpoint.generation = 4;
  assert.match(checkEffective({ session: { messages: [wrongGen.row] } },
    { tasks: [exp], ordinary: [], textOf, sha16 }).failures.join(" "), /checkpointGen/);

  const wrongStatus = taskRow();
  wrongStatus.row.toolResult.details.status = "running";
  assert.match(checkEffective({ session: { messages: [wrongStatus.row] } },
    { tasks: [exp], ordinary: [], textOf, sha16 }).failures.join(" "), /status/);

  const dup = { session: { messages: [row, row] } };
  assert.match(checkEffective(dup, { tasks: [exp], ordinary: [], textOf, sha16 }).failures.join(" "), /duplicate-row-id:task-0x2/);

  const badOrdinary = { session: { messages: [row, { id: "u1", role: "assistant", content: "hello" }] } };
  assert.match(checkEffective(badOrdinary, { tasks: [exp], ordinary, textOf, sha16 }).failures.join(" "), /u1:role/);
});

test("latencyStats: distribution and empty input", () => {
  assert.equal(latencyStats([]), null);
  const s = latencyStats([10, 1, 7, 7, 100]);
  assert.deepEqual([s.n, s.min, s.median, s.p95, s.max, s.mean], [5, 1, 7, 100, 100, 25]);
});

test("parseArgs: only --host-bin/--out/--keep/--help; everything else rejected", () => {
  assert.deepEqual(parseArgs([]), { hostBin: null, out: null, keep: false, help: false });
  const c = parseArgs(["--host-bin=/tmp/h", "--out", "r.json", "--keep"]);
  assert.deepEqual(c, { hostBin: "/tmp/h", out: "r.json", keep: true, help: false });
  assert.equal(parseArgs(["--help"]).help, true);
  for (const bad of [["--runs=32"], ["--compare", "a", "b"], ["positional"], ["--host-bin"], ["--out="], ["--keep=x"]]) {
    assert.throws(() => parseArgs(bad), /unsupported|needs/, JSON.stringify(bad));
  }
});

test("fixed scenario scale: pads cross the historical 32MiB reference and generate >>residue superseded volume", () => {
  // Snapshot lines duplicate the text (content + toolResult text): the
  // seeded live set is ~37.9MB on the baseline binary. Lower bound here
  // uses x2 text only (envelopes excluded), still >32MiB. The constant
  // is a historical scale reference, not a current scan ceiling.
  assert.equal(HISTORICAL_SCAN_CEILING_BYTES, 32 * MIB);
  const liveLowerBound = 31 * PAD_SETTLED * 2 + PAD_PROGRESS * 2;
  assert.ok(liveLowerBound > HISTORICAL_SCAN_CEILING_BYTES);
  const crossPayloadLowerBound = CROSS_UPDATES * PAD_CROSS * 2;
  assert.ok(crossPayloadLowerBound > maxResidueDeadBytes(38_000_000) * 4);
});

const PAD_SETTLED = 600_000;
const PAD_PROGRESS = 300_000;
const PAD_CROSS = 300_000;
const CROSS_UPDATES = 200;
