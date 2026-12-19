/**
 * Controlled big-payload fixture for the opt-in large-payload mode of
 * `scripts/e2e-scoped-history-real-host.mjs`.
 *
 * Mirrors the Rust ignored `history_scope_perf` fixture
 * (`crates/host-core/src/sessions/history_scope_perf_tests.rs`): 60
 * top-level rows precede one `Task` row, 1327 child rows owned by that
 * Task call follow it (every eighth is an 80 KiB tool-result row; the
 * rest are 8 KiB text rows), and 39 top-level rows follow the children.
 * MAIN therefore counts 100 top-level rows, so its tail page spans the
 * whole Task block and returns 100 + 1327 rows under the legacy
 * full-span baseline. ASCII only, so string length equals bytes.
 *
 * This module only builds the synthetic rows; seeding, timing, and
 * assertions live in the harness script.
 */

const FIXTURE_TIMESTAMP = "2026-10-18T00:00:02.000Z";

export const LARGE_SESSION = "scope-real-large-payload";
export const LARGE_TASK_MESSAGE_ID = "large-task-msg";
export const LARGE_CALL_ID = "large-call-1";
export const LARGE_DELEGATION_ID = "large-delegation-1";
export const LARGE_TAIL_MESSAGE_ID = "large-tail-38";
export const LARGE_LAST_CHILD_ID = "large-child-1326";

export const LARGE_PRE_TASK_TOP = 60;
export const LARGE_CHILD_ROWS = 1327;
export const LARGE_POST_TASK_TOP = 39;
export const LARGE_TOP_LEVEL_ROWS = LARGE_PRE_TASK_TOP + 1 + LARGE_POST_TASK_TOP;
export const LARGE_PHYSICAL_ROWS = LARGE_TOP_LEVEL_ROWS + LARGE_CHILD_ROWS;

export const LARGE_TOOL_EVERY = 8;
export const LARGE_TOOL_TEXT_BYTES = 80 * 1024;
export const LARGE_CHILD_TEXT_BYTES = 8 * 1024;
export const LARGE_TOP_TEXT_BYTES = 4 * 1024;

/**
 * Deterministic legacy-baseline expectation. A future projection mode
 * (bounded span delivery) must not reuse these numbers: it should record
 * its own expected counts alongside, not replace this baseline.
 */
export const LARGE_BASELINE_EXPECTED = {
  mode: "legacy-full-span-baseline",
  topLevelRows: LARGE_TOP_LEVEL_ROWS,
  childRows: LARGE_CHILD_ROWS,
  returnedRows: LARGE_PHYSICAL_ROWS,
};

const CHILD_TEXT = "c".repeat(LARGE_CHILD_TEXT_BYTES);
const TOOL_TEXT = "r".repeat(LARGE_TOOL_TEXT_BYTES);
const TOP_TEXT = "t".repeat(LARGE_TOP_TEXT_BYTES);

function fixtureMessage(id, role, content, extra = {}) {
  return { id, role, content, createdAt: FIXTURE_TIMESTAMP, status: "complete", ...extra };
}

function largeTaskRow() {
  return fixtureMessage(LARGE_TASK_MESSAGE_ID, "tool", "", {
    toolName: "Task",
    toolCallId: LARGE_CALL_ID,
    toolStatus: "success",
    toolArgs: {
      agent: "explorer",
      description: "Trace the cache",
      task: "Trace why the session cache misses after a restart.",
    },
    toolResult: {
      details: {
        delegationId: LARGE_DELEGATION_ID,
        agent: "explorer",
        status: "completed",
        startedAt: 1_000,
        completedAt: 42_000,
        modelId: "fixture-model",
        thinkingLevel: "medium",
        toolCalls: 2,
        turns: 1,
        contextTokens: 1234,
      },
    },
  });
}

export function largePayloadMessages() {
  const rows = [];
  for (let index = 0; index < LARGE_PRE_TASK_TOP; index += 1) {
    rows.push(
      fixtureMessage(`large-top-${index}`, index % 2 === 0 ? "user" : "assistant", `top ${index} ${TOP_TEXT}`),
    );
  }
  rows.push(largeTaskRow());
  for (let index = 0; index < LARGE_CHILD_ROWS; index += 1) {
    const id = `large-child-${index}`;
    if (index % LARGE_TOOL_EVERY === LARGE_TOOL_EVERY - 1) {
      rows.push(
        fixtureMessage(id, "tool", "read ok", {
          parentToolCallId: LARGE_CALL_ID,
          agentName: "explorer",
          toolName: "Read",
          toolCallId: `large-child-call-${index}`,
          toolStatus: "success",
          toolArgs: { path: `src/file-${index}.rs` },
          toolResult: { content: TOOL_TEXT },
        }),
      );
    } else {
      rows.push(
        fixtureMessage(id, "assistant", `child ${index} ${CHILD_TEXT}`, {
          parentToolCallId: LARGE_CALL_ID,
          agentName: "explorer",
        }),
      );
    }
  }
  for (let index = 0; index < LARGE_POST_TASK_TOP; index += 1) {
    rows.push(
      fixtureMessage(
        `large-tail-${index}`,
        index % 2 === 0 ? "user" : "assistant",
        `tail ${index} ${TOP_TEXT}`,
      ),
    );
  }
  return rows;
}
