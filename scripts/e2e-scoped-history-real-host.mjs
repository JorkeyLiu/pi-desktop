#!/usr/bin/env node
/**
 * E2E-207b/c/d/e — scoped transcript history through the real Desktop build,
 * the real Rust host-core binary, and an isolated synthetic profile.
 *
 * What is real here:
 *   - the renderer is `apps/desktop/out/renderer` from the final source tree;
 *   - Electron Main is the built `apps/desktop/out/main` of the same tree;
 *   - the host is the freshly built `pi-desktop-host-core` executable, reached
 *     over its own NDJSON RPC by the production Main handlers;
 *   - a sidecar proxy around the host records every `session.get` request and
 *     the shape of its real answer, without rewriting either direction.
 *
 * What is synthetic: one temporary data directory, one temporary workspace,
 * one temporary Electron profile, and a transcript fixture written through the
 * host's own `session.import`. No provider, model, agent prompt, personal data
 * directory, or real network call is used.
 *
 * Sequence:
 *   1. sidebar opens the delegate-heavy session -> the main read is scoped
 *      `{kind:"main"}` and bounded: the limit counts top-level rows, and
 *      the live renderer sends both projection flags, so the opening
 *      (bounded-latest) answer is the facts projection — eligible
 *      children physically inside that counting page's span are omitted
 *      and their run facts ride on the retained Task rows, at the legacy
 *      physical cursors; a cursor-paged older main read stays
 *      unprojected and carries those children again;
 *   2. scrolling to the head loads one older main page and ends at the head;
 *   3. the root Task card opens its own `{kind:"delegation", id}` page; the
 *      panel pages to its head while the main window is replaced and restored;
 *   4. a finalized cached entry reopens with no panel read, while an entry a
 *      live publication touched after its last durable answer reads one tail
 *      page and merges it over the rows it already holds; a second alias of
 *      the chain keeps the same tab and spends no read;
 *   5. searching a nested child opens the owning tab and highlights the row,
 *      while the main transcript never renders that child standalone;
 *   6. a settlement + handoff checkpoint is appended through the host's
 *      `session.appendMessage` runtime path while the launch row is old; the
 *      transcript stays byte-identical and a snapshot sidecar appears;
 *   7. both desktop and host are restarted; the card reads settled, the full
 *      report (and the `TaskWait` batch text) survives, the recovered
 *      catalog marks an unsettled run `interrupted`, never phantom `running`,
 *      and a progress heartbeat snapshot never wins over the later completed
 *      `TaskWait` batch for the same delegation.
 *
 * Usage:
 *   PI_DESKTOP_HOST_BIN=<freshly built host> node scripts/e2e-scoped-history-real-host.mjs
 *
 * Optional:
 *   PI_SCOPED_ARTIFACT_DIR  directory for screenshots, host log, and result JSON.
 *   PI_SCOPED_KEEP_TMP=1    keep the harness-owned temporary root on every
 *                           exit path; the retained path is printed.
 *   PI_SCOPED_BASE_REF      comparison ref for the recorded base (defaults to
 *                           the integration branch, then origin/main).
 *   PI_SCOPED_PERF_PROFILE  opt-in (`=1`): additionally measure, in the result
 *                           JSON under `performanceProfile`, the initial main
 *                           page's click-to-display span and its `session.get`
 *                           proxy round-trip (request/response NDJSON bytes
 *                           and duration, measured at the harness proxy, not
 *                           inside host-core), the subagent panel's first-page
 *                           equivalents, `agent.getStatus` elapsed (the only
 *                           existing runtime-status read; there is no
 *                           `getRuntime` surface), and `ps` CPU/RSS for the
 *                           two PIDs this harness spawned (Electron main and
 *                           the real host child) on macOS/Linux. Default off:
 *                           behavior and artifacts are unchanged.
 *   PI_SCOPED_LARGE_PAYLOAD opt-in (`=1`): seed only the controlled
 *                           large-payload fixture (see
 *                           `scripts/e2e/large-payload-fixture.mjs`: 100
 *                           top-level rows spanning 1327 Task children,
 *                           an 80 KiB tool payload every eighth child),
 *                           skip the seed full read so the first sidebar
 *                           open measures the cold layout, then finish
 *                           after the main page, the Task panel page, and
 *                           post-measurement controls in fresh host
 *                           processes. The live renderer normally sends
 *                           the candidate bounded-latest-main request
 *                           (both `projectChildPayloads: true` and
 *                           `projectChildFacts: true`; the Host contract
 *                           is facts-first/exclusive): the opening read
 *                           must carry both, return the facts projection
 *                           (`mainDisplayProjection: "childRunFacts"`,
 *                           eligible children omitted, oracle-retained
 *                           rows only), keep the legacy cursors and the
 *                           physical `messageCount`, and fail if a
 *                           flag-absent legacy re-read happened during
 *                           first open. The legacy 1427-row page is
 *                           asserted only on the separate flag-absent
 *                           warm/cold controls below (golden baseline),
 *                           never as the candidate expectation.
 *                           Legacy controls (flag absent, through the
 *                           same proxy so NDJSON bytes match) run only
 *                           after the cold measurement: a warm-layout
 *                           pair on the seeded data directory and a
 *                           cold-layout read on a freshly seeded
 *                           temporary data directory. The deterministic
 *                           bulk assertion compares the live candidate
 *                           read's serialized child bytes against the
 *                           cold legacy control (>= 95% removed).
 *                           Alongside those controls, the same mode runs
 *                           the `projectChildFacts` Host contract against
 *                           dedicated synthetic sessions
 *                           (`scripts/e2e/child-facts-fixture.mjs`): a
 *                           structural session (nested/legacy/duplicate-call
 *                           Task rows, unsupported child shapes) and scale
 *                           sessions with 100/1k/10k eligible children,
 *                           compared against an independent test-side fold
 *                           of the canonical facts semantics. That scenario
 *                           is Host-contract only (direct Host RPC): it does
 *                           not exercise Main flag forwarding or renderer
 *                           consumption, and it requires a Host binary built
 *                           with the `projectChildFacts` contract.
 *                           Implies the perf profile (main-page NDJSON
 *                           bytes/RTT and click-to-visible spans are
 *                           observational; no latency threshold is
 *                           asserted). Default off: the 19-phase journey
 *                           below is unchanged.
 *   PI_SCOPED_DELEGATION_RUNS opt-in (`=1`): seed only a separate
 *                           synthetic ordinary session (see
 *                           `delegationRunsSeedRows` below: a minimal
 *                           `session.import` shell, then the running
 *                           Task, its eligible children, the same-id
 *                           settlement refresh, and the parent tail
 *                           through `session.appendMessage` — the
 *                           production write path; an import-only
 *                           session is legacy/absent for delegation
 *                           runs and can never earn the response echo),
 *                           deliberately distinct from the
 *                           unsupported default/large fixtures), skip
 *                           the seed full read, open it from the
 *                           sidebar in the real renderer, and verify
 *                           the real renderer -> host `session.get`
 *                           request carries BOTH `delegationRuns:true`
 *                           and `projectChildFacts:true` (bounded
 *                           latest main), the actual host response
 *                           echoes `delegationRuns:true` (the literal
 *                           boolean field at result or session level,
 *                           recorded at the sidecar proxy via
 *                           `delegationRunsEcho` /
 *                           `delegationRunsMarkerSource`), the
 *                           ordinary rendered main view still shows
 *                           the settled Task card with facts and no
 *                           standalone non-final child rows, and the
 *                           authoritative delegation detail/load
 *                           (Task card panel in the renderer plus a
 *                           direct host delegation read) still returns
 *                           the original child rows. The default
 *                           19-phase journey and the large-payload
 *                           mode keep their existing expectations
 *                           unchanged and are not altered or weakened
 *                           by this mode. Implies the perf profile,
 *                           as in large-payload mode. Requires a
 *                           renderer/host build implementing the
 *                           `delegationRuns` request flag and its
 *                           response echo; until then this mode fails
 *                           at the request/response assertions rather
 *                           than passing silently. Default off.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
const LARGE_PAYLOAD = process.env.PI_SCOPED_LARGE_PAYLOAD === "1";
const DELEGATION_RUNS_MODE = process.env.PI_SCOPED_DELEGATION_RUNS === "1";
assert(
  !(LARGE_PAYLOAD && DELEGATION_RUNS_MODE),
  "PI_SCOPED_LARGE_PAYLOAD and PI_SCOPED_DELEGATION_RUNS seed different synthetic sessions and must not be enabled together",
);
const PERF_PROFILE = process.env.PI_SCOPED_PERF_PROFILE === "1" || LARGE_PAYLOAD || DELEGATION_RUNS_MODE;
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { resolveElectronBinary } from "./e2e/boot.mjs";
import { e2eEnv } from "./e2e/visibility.mjs";
import { Host } from "./e2e/host.mjs";
import {
  HarnessLifecycle,
  keepFlagEnabled,
  noteCleanupOutcome,
  stopChildProcess,
} from "./e2e/harness-lifecycle.mjs";
import {
  LARGE_BASELINE_EXPECTED,
  LARGE_CHILD_ROWS,
  LARGE_CHILD_TEXT_BYTES,
  LARGE_DELEGATION_ID,
  LARGE_LAST_CHILD_ID,
  LARGE_LAST_TOOL_CHILD_ID,
  LARGE_CALL_ID,
  LARGE_PHYSICAL_ROWS,
  LARGE_PROJECTED_EXPECTED,
  LARGE_SESSION,
  LARGE_TAIL_MESSAGE_ID,
  LARGE_TASK_MESSAGE_ID,
  LARGE_THINKING_CHILDREN,
  LARGE_TOP_LEVEL_ROWS,
  largePayloadMessages,
} from "./e2e/large-payload-fixture.mjs";
import {
  FACTS_DELEGATION_MAIN,
  FACTS_ROUNDTRIP_TOKEN,
  FACTS_SCALE_COUNTS,
  FACTS_SESSION,
  FACTS_STRUCTURAL_EXPECTED,
  expectedChildRunFacts,
  scaleFactsMessages,
  scalePrefix,
  scaleSessionId,
  structuralFactsMessages,
} from "./e2e/child-facts-fixture.mjs";
import { assertForkCarriesSource } from "./e2e/scoped-fork-comparison.mjs";
import {
  evaluateLoadedBottomClamp,
  isLoadedBottomCandidate,
} from "./e2e/scoped-history-loaded-bottom.mjs";

// Scale-fixture message identity: every row id in a scale session is
// namespaced by scalePrefix(childCount) (see scaleFactsMessages), so the
// root/task/tail anchors derive through this one helper.
const scaleId = (childCount, suffix) => `${scalePrefix(childCount)}-${suffix}`;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_HOST =
  process.env.PI_DESKTOP_HOST_BIN || join(root, "target/debug/pi-desktop-host-core");
const artifactDir =
  process.env.PI_SCOPED_ARTIFACT_DIR ||
  join(process.env.PI_SCRATCH_DIR || tmpdir(), "artifacts", "scoped-history-real-host");
const { appDir, electronBinary } = resolveElectronBinary(root);
assert(
  existsSync(REAL_HOST),
  `fresh host binary missing at ${REAL_HOST}; build it with cargo build -p host-core --locked first`,
);
assert(
  existsSync(join(appDir, "out/renderer/index.html")) && existsSync(join(appDir, "out/main/index.js")),
  "Desktop build is missing; run the final JS build first",
);
mkdirSync(artifactDir, { recursive: true });

const SESSION_A = "scope-real-delegate-heavy";
const SESSION_B = "scope-real-ordinary";
const SESSION_A_TITLE = "Delegate history fixture";
const SESSION_B_TITLE = "Ordinary conversation";
const DELEGATION = "delegation-1";
const CALL_1 = "call-1";
const CALL_2 = "call-2";
const CALL_3 = "call-3";
const TASK_1 = "task-1-msg";
const TASK_2 = "task-2-msg";
const TASK_3 = "task-3-msg";
const TASK_WAIT = "task-wait-msg";
const WAIT_CALL = "wait-1";
const WAIT_DELEGATION = "delegation-2";
const NESTED_TARGET = "child-1-500";
const NESTED_TOKEN = "REALHOST_NESTED_TARGET_TOKEN";
const TASKWAIT_REPORT =
  "TaskWait batch report for the resumed run: the resumed segment finished and this exact text is the batch the parent read.";
/**
 * Per-call `description` values for the chain's Task rows. The root's title
 * differs from each resume segment's own description so a bounded-latest
 * page retaining only the resumes can be told apart by title source: the
 * host's `chainDescription` fact must name the chain root, never the
 * retained row's own description.
 */
const ROOT_TITLE = "Trace the cache";
const RESUME_TITLE = "Resume: check the index";
const THIRD_TITLE = "Third segment: verify the refresh";
const FINAL_REPORT =
  "Final settled report: the cache misses were traced to a stale session index after restart. " +
  "The index now refreshes from the transcript prefix before the first read, and the restart replay is bounded " +
  "to top-level records. Checkpoint generation one records the installed handoff.";
/**
 * Separate synthetic variant for the opt-in delegation-runs mode
 * (`PI_SCOPED_DELEGATION_RUNS=1`). Deliberately ordinary: a single
 * Task run seeded the way production writes it — running Task row,
 * eligible child rows, same-id settlement refresh — framed by
 * ordinary top-level rows, and nothing the existing default/large
 * fixtures exercise (no nested Task, no resume segments, no
 * TaskWait) — so an echo that is only defined for ordinary eligible
 * settled runs is not conflated with those unsupported shapes. All
 * ids are namespaced `dr-…` so they cannot collide with the default
 * fixture's ids in the shared synthetic Host DB.
 */
const DR_SESSION = "scope-real-delegation-runs";
const DR_SESSION_TITLE = "Delegation runs fixture";
const DR_DELEGATION = "dr-delegation-1";
const DR_CALL = "dr-call-1";
const DR_TASK = "dr-task-msg";
const DR_CHILD_IDS = [
  "dr-child-0",
  "dr-child-1",
  "dr-child-2",
  "dr-child-3",
  "dr-child-4",
  "dr-child-5",
];
const DR_LAST_CHILD_ID = DR_CHILD_IDS.at(-1);
const DR_CHILD_TOKEN = "DR_AUTHORITATIVE_CHILD_TOKEN";
const DR_REPORT =
  "Delegation runs settled report: the ordinary run finished and this exact child text is the authoritative detail the panel must load.";
/** Deduped physical rows of the delegation-runs fixture: root user, one settled Task (running + settlement appends share its id), six children, tail user. */
const DR_PHYSICAL_ROWS = 1 + 1 + DR_CHILD_IDS.length + 1;
/**
 * The renderer's local Subagent page policy, read from the source this build
 * ships. One read returns at most this many selected child rows, so the
 * expected read count follows the policy instead of a copied literal.
 */
const SUBAGENT_PAGE = Number(
  /SUBAGENT_HISTORY_PAGE_SIZE = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-history.ts"), "utf8"),
  )?.[1],
);
assert(Number.isFinite(SUBAGENT_PAGE) && SUBAGENT_PAGE > 0, "the subagent page policy is stated in the renderer source");
const MAIN_PAGE_SIZE = Number(
  /TRANSCRIPT_PAGE_SIZE = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/transcript-reading.ts"), "utf8"),
  )?.[1],
);
assert(Number.isFinite(MAIN_PAGE_SIZE) && MAIN_PAGE_SIZE > 0, "the main page policy is stated in the renderer source");
/**
 * How the loaded rows of a delegate page reach the DOM: a bounded first run,
 * then bounded batches. Both are read from the source this build ships for the
 * same reason as the page policy - the assertion states the shipped commit
 * shape, not a copied literal.
 */
const SUBAGENT_ROW_WINDOW_FIRST_ROWS = Number(
  /SUBAGENT_ROW_WINDOW_FIRST_ROWS = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-row-window.ts"), "utf8"),
  )?.[1],
);
const SUBAGENT_ROW_WINDOW_STEP_ROWS = Number(
  /SUBAGENT_ROW_WINDOW_STEP_ROWS = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-row-window.ts"), "utf8"),
  )?.[1],
);
const SUBAGENT_ROW_WINDOW_MAX_ROWS = Number(
  /SUBAGENT_ROW_WINDOW_MAX_ROWS = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-row-window.ts"), "utf8"),
  )?.[1],
);
assert(
  Number.isFinite(SUBAGENT_ROW_WINDOW_MAX_ROWS) && SUBAGENT_ROW_WINDOW_MAX_ROWS > 0,
  "the subagent mounted-row bound is stated in the renderer source",
);
/** Mounted slice bound plus a turn's separately standing prompt row. */
const SUBAGENT_MOUNTED_BOUND = SUBAGENT_ROW_WINDOW_MAX_ROWS + 1;
assert(
  Number.isFinite(SUBAGENT_ROW_WINDOW_FIRST_ROWS) && SUBAGENT_ROW_WINDOW_FIRST_ROWS > 0,
  "the subagent first mount is stated in the renderer source",
);
assert(
  Number.isFinite(SUBAGENT_ROW_WINDOW_STEP_ROWS) && SUBAGENT_ROW_WINDOW_STEP_ROWS > 0,
  "the subagent batch size is stated in the renderer source",
);
/**
 * The chain this real-host fixture pages through: four whole pages plus a short
 * head. Three older reads still start inside the root run's children and the
 * fourth is the read that reaches its first child, so the real-wheel trace
 * keeps both its multi-page coverage and its one prompt-entry observation at
 * the current page policy. The two resume runs add their five and three rows.
 */
const CHAIN_CHILD_TOTAL = 4 * SUBAGENT_PAGE + 101;
const FIRST_RUN_CHILDREN = CHAIN_CHILD_TOTAL - 8;
const TOP_LEVEL_TOTAL = 150;
const ORDINARY_ROWS = 140;
/** Physical index of each run's own `Task` row and of its first selected child. */
const CALL_1_TASK_INDEX = 1;
const CALL_1_FIRST_CHILD = CALL_1_TASK_INDEX + 1;
const CALL_2_TASK_INDEX = CALL_1_TASK_INDEX + 1 + FIRST_RUN_CHILDREN + ORDINARY_ROWS;
const CALL_2_FIRST_CHILD = CALL_2_TASK_INDEX + 1;
const CALL_3_TASK_INDEX = CALL_2_FIRST_CHILD + 5 + 1;
const CALL_3_FIRST_CHILD = CALL_3_TASK_INDEX + 1;
/** The chain's own selected range: every child row it owns, in physical order. */
const CHAIN_SELECTION_START = CALL_1_FIRST_CHILD;
const CHAIN_SELECTION_END = CALL_3_FIRST_CHILD + 3;
/**
 * Physical indices of the fixture's top-level rows, in fixture order: the
 * root prompt, the root Task, every ordinary row, the two resume Tasks and
 * the TaskWait, then the tail. A bounded MAIN read counts only these rows
 * (its `messageLimit`). The opening bounded-latest read sends both
 * projection flags, so it is the facts projection: its retained set is
 * exactly its 100 counted top-level rows, the resume runs' eight span
 * children (`MAIN_TAIL_PAGE_CHILD_IDS`) are omitted, and their facts ride
 * on TASK_2/TASK_3 at the legacy physical cursors. The older page is
 * cursor-paged (`messageBefore`), outside the facts projection's
 * eligibility, so it stays unprojected: exactly the remaining top-level
 * rows plus the root run's children. Both expectations are derived from
 * this layout (and, for the opening facts, cross-checked against the
 * independent `expectedChildRunFacts` oracle over the preexisting
 * full-before slice), not copied from a wire answer.
 */
const MAIN_TOP_LEVEL_INDICES = [
  0,
  CALL_1_TASK_INDEX,
  ...Array.from({ length: ORDINARY_ROWS }, (_, index) => CALL_1_FIRST_CHILD + FIRST_RUN_CHILDREN + index),
  CALL_2_TASK_INDEX,
  CALL_2_TASK_INDEX + 1 + 5,
  CALL_3_TASK_INDEX,
  ...Array.from({ length: 5 }, (_, index) => CALL_3_FIRST_CHILD + 3 + index),
];
assert.equal(MAIN_TOP_LEVEL_INDICES.length, TOP_LEVEL_TOTAL, "the derived top-level layout covers the fixture");
const MAIN_TAIL_PAGE_TOP = MAIN_TOP_LEVEL_INDICES.slice(-MAIN_PAGE_SIZE);
const MAIN_TAIL_PAGE_START = MAIN_TAIL_PAGE_TOP[0];
const MAIN_TAIL_PAGE_END = MAIN_TOP_LEVEL_INDICES.at(-1) + 1;
const MAIN_TAIL_PAGE_CHILD_IDS = [
  ...Array.from({ length: 5 }, (_, index) => `child-2-${index}`),
  "child-3-a",
  "child-3-b",
  "child-3-c",
];
const MAIN_OLDER_PAGE_TOP_COUNT = TOP_LEVEL_TOTAL - MAIN_PAGE_SIZE;
const MAIN_OLDER_PAGE_RETURNED_ROWS = MAIN_TAIL_PAGE_START;
const MAIN_OLDER_PAGE_CHILD_ROWS = MAIN_OLDER_PAGE_RETURNED_ROWS - MAIN_OLDER_PAGE_TOP_COUNT;

const timestamp = (second) =>
  new Date(Date.UTC(2026, 9, 18, 0, 0, second)).toISOString();
const isoAt = (second) => timestamp(second);

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: isoAt(2), status: "complete", ...extra };
}

function taskRow(id, callId, delegationId, status, resume, description = ROOT_TITLE, extraDetails = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: {
      agent: "explorer",
      description,
      task: "Trace why the session cache misses after a restart.",
      ...(resume ? { resume } : {}),
    },
    toolResult: {
      details: {
        delegationId,
        agent: "explorer",
        status,
        startedAt: 1_000,
        ...(status === "running" ? {} : { completedAt: 42_000 }),
        modelId: "fixture-model",
        thinkingLevel: "medium",
        toolCalls: 2,
        turns: 1,
        contextTokens: 1234,
        ...extraDetails,
      },
    },
  });
}

function childRow(id, content, callId, extra = {}) {
  return message(id, "assistant", content, {
    parentToolCallId: callId,
    agentName: "explorer",
    ...extra,
  });
}

function fixtureMessages() {
  const rows = [];
  rows.push(message("root-user", "user", "Fix the cache after restart."));
  rows.push(taskRow(TASK_1, CALL_1, DELEGATION, "completed", undefined));
  for (let index = 0; index < FIRST_RUN_CHILDREN; index += 1) {
    const id = `child-1-${index}`;
    rows.push(
      childRow(
        id,
        index === 500
          ? `child chain row ${index} ${NESTED_TOKEN}`
          : `child chain row ${index}`,
        CALL_1,
      ),
    );
  }
  for (let index = 0; index < ORDINARY_ROWS; index += 1) {
    const id = `ordinary-${index}`;
    rows.push(
      message(id, index % 2 === 0 ? "user" : "assistant", `ordinary conversation row ${index}`),
    );
  }
  rows.push(taskRow(TASK_2, CALL_2, WAIT_DELEGATION, "completed", DELEGATION, RESUME_TITLE));
  for (let index = 0; index < 5; index += 1) {
    rows.push(childRow(`child-2-${index}`, `resumed chain row ${index}`, CALL_2));
  }
  rows.push(
    message(TASK_WAIT, "tool", "", {
      toolName: "TaskWait",
      toolCallId: WAIT_CALL,
      toolStatus: "success",
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: WAIT_DELEGATION,
              agent: "explorer",
              status: "completed",
              report: TASKWAIT_REPORT,
              startedAt: 1_000,
              completedAt: 42_000,
            },
          ],
        },
      },
    }),
  );
  rows.push(taskRow(TASK_3, CALL_3, "delegation-3", "running", WAIT_DELEGATION, THIRD_TITLE));
  rows.push(childRow("child-3-a", "third segment first row", CALL_3));
  rows.push(childRow("child-3-b", "third segment middle row", CALL_3));
  // The delegate's final assistant row is also the report evidence a restart
  // recovers when no TaskWait batch exists for this run.
  rows.push(childRow("child-3-c", FINAL_REPORT, CALL_3));
  for (let index = 0; index < 5; index += 1) {
    rows.push(message(`tail-${index}`, index % 2 === 0 ? "user" : "assistant", `tail row ${index}`));
  }
  return rows;
}

/**
 * The separate ordinary delegation-runs fixture (see the `DR_…`
 * constants above), in producer order. Reuses the existing
 * `taskRow`/`childRow` builders exactly as `fixtureMessages()` does.
 *
 * Seeding splits into a minimal `session.import` shell (only the
 * root user row) plus one sequential `session.appendMessage` per
 * append row, mirroring the production producer
 * (`scripts/e2e/heavy-session-main-compare.mjs`): a running Task row
 * first, its six eligible children (the last carrying the
 * authoritative report text with its token), then a same-id
 * settlement refresh of the Task row, then the parent tail. The
 * settlement append carries the same `DR_TASK` id as the running
 * row, so keep-last dedupe leaves one logical Task row:
 * `importRows.length + appendRows.length` counts the duplicate,
 * while the deduped row count is `DR_PHYSICAL_ROWS`. An import-only
 * session is legacy/absent for delegation runs — it creates no
 * tracked run records and can never earn the response echo — which
 * is why the run itself must arrive through the append path.
 */
function delegationRunsSeedRows() {
  const rootUser = message("dr-root-user", "user", `Ordinary delegation runs prompt ${DR_CHILD_TOKEN}.`);
  const children = DR_CHILD_IDS.map((id, index) =>
    childRow(
      id,
      id === DR_LAST_CHILD_ID ? `${DR_REPORT} ${DR_CHILD_TOKEN}` : `delegation runs child row ${index}`,
      DR_CALL,
    ),
  );
  const appendRows = [
    taskRow(DR_TASK, DR_CALL, DR_DELEGATION, "running", undefined),
    ...children,
    taskRow(DR_TASK, DR_CALL, DR_DELEGATION, "completed", undefined),
    message("dr-tail-user", "user", "Ordinary tail after the settled run."),
  ];
  const physicalRowIds = [rootUser, ...appendRows].map((row) => row.id);
  assert.equal(
    new Set(physicalRowIds).size,
    DR_PHYSICAL_ROWS,
    "the delegation-runs fixture layout is the stated deduped physical row count",
  );
  assert.equal(
    appendRows.filter((row) => row.id === DR_TASK).length,
    2,
    "the running Task and its same-id settlement refresh both travel the append path",
  );
  return { importRows: [rootUser], appendRows };
}

function summary(id, title, createdSecond) {
  return {
    id,
    title,
    messageCount: 0,
    projectPath: null,
    modelId: null,
    providerId: null,
    agentId: "default",
    mode: "agent",
    thinkingLevel: "medium",
    permissionMode: "auto",
    updatedAt: isoAt(createdSecond),
    createdAt: isoAt(createdSecond),
    scheduledRun: false,
  };
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function transcriptFiles(dataDir) {
  return readdirSync(dataDir, { recursive: true })
    .filter((name) => String(name).endsWith(".jsonl"))
    .map((name) => join(dataDir, String(name)));
}

/** One append-only proxy in front of the real host, logging RPC shape only. */
function writeHostProxy(tempRoot) {
  const path = join(tempRoot, "host-proxy.mjs");
  const logPath = join(tempRoot, "host-rpc.jsonl");
  const gatePath = join(tempRoot, "older-read-gate");
  writeFileSync(
    path,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";

const real = ${JSON.stringify(REAL_HOST)};
const log = ${JSON.stringify(logPath)};
const gate = ${JSON.stringify(gatePath)};
const perf = ${JSON.stringify(PERF_PROFILE)};
const hostPidPath = ${JSON.stringify(join(tempRoot, "host-child.pid"))};
// The log outlives one host process: a restart spawns this proxy again, so the
// request counter must continue from what the file already holds. Evidence
// ranges taken before a restart then still address the later reads.
let seq = 0;
if (existsSync(log)) {
    for (const line of readFileSync(log, "utf8").split(String.fromCharCode(10))) {
    try {
      const event = JSON.parse(line);
      if (event.kind === "request" && Number.isInteger(event.seq)) {
        seq = Math.max(seq, event.seq);
      }
    } catch {
      // A partially flushed line is not a request yet.
    }
  }
}
const pending = new Map();
const held = [];

function logEvent(event) {
  appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\\n");
}

function summarize(method, params, result) {
  if (method !== "session.get" || !result || typeof result !== "object") return {};
  const session = result.session;
  if (!session) return { session: null };
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const ids = messages.map((message) => message.id);
  const compactIds = ids.length <= 130 ? ids : [...ids.slice(0, 45), "..." + (ids.length - 90) + "...", ...ids.slice(-45)];
  const childMessages = messages.filter((message) => message.parentToolCallId);
  const serializedBytes = (message) => Buffer.byteLength(JSON.stringify(message), "utf8");
  const projectedMessages = childMessages.filter((message) => message.childPayloadSummary);
  const markerWellFormed = (message) =>
    typeof message.childPayloadSummary.hasContent === "boolean" &&
    typeof message.childPayloadSummary.hasThinking === "boolean";
  const taskRows = messages
    .filter((message) => message.role === "tool" && message.toolName === "Task")
    .map((message) => {
      const details = message.toolResult && message.toolResult.details;
      const resultText = details && typeof details.result === "string" ? details.result : "";
      const checkpoint = details && details.handoffCheckpoint;
      return {
        id: message.id,
        callId: message.toolCallId,
        delegationId: details && details.delegationId,
        status: details && details.status,
        resultLength: resultText.length,
        resultMatches: resultText === ${JSON.stringify(FINAL_REPORT)},
        checkpointGeneration: checkpoint && checkpoint.generation,
      };
    });
  // Delegation-runs response echo, observed without rewriting the
  // answer: the literal boolean true on result.delegationRuns or
  // session.delegationRuns (the shared contract's SessionDetail
  // echo; only literal true counts, never a string or an array).
  // Only the matching source is named; an ordinary historyRuns
  // array at session level is never the echo (it is recorded
  // separately as historyRuns), and mainDisplayProjection stays
  // its own recorded field.
  const delegationRunsMarker = [
    ["result.delegationRuns", result.delegationRuns],
    ["session.delegationRuns", session.delegationRuns],
  ].find(([, value]) => value === true);
  return {
    id: session.id,
    historyScope: session.historyScope ?? null,
    mainDisplayProjection: session.mainDisplayProjection ?? null,
    delegationRunsEcho: Boolean(delegationRunsMarker),
    delegationRunsMarkerSource: delegationRunsMarker ? delegationRunsMarker[0] : null,
    factsRows: messages.filter((message) => message.childRunFacts).length,
    factsTaskIds: messages.filter((message) => message.childRunFacts).map((message) => message.id),
    factsByTaskId: Object.fromEntries(
      messages.filter((message) => message.childRunFacts).map((message) => [message.id, message.childRunFacts]),
    ),
    chainDescriptionTaskIds: messages.filter((message) => typeof message.chainDescription === "string").map((message) => message.id),
    chainDescriptionsByTaskId: Object.fromEntries(
      messages.filter((message) => typeof message.chainDescription === "string").map((message) => [message.id, message.chainDescription]),
    ),
    messageCount: session.messageCount,
    messageStart: session.messageStart,
    messageEnd: session.messageEnd,
    hasMoreBefore: session.hasMoreBefore,
    hasMoreAfter: session.hasMoreAfter,
    navigationParentId: session.navigationParent && session.navigationParent.id,
    returnedRows: messages.length,
    childRows: messages.filter((message) => message.parentToolCallId).length,
    childOrderDigest: createHash("sha256").update(childMessages.map((message) => message.id).join("\\n")).digest("hex"),
    projectedChildRows: projectedMessages.length,
    unprojectedChildRows: childMessages.length - projectedMessages.length,
    markedWithContent: projectedMessages.filter((message) => message.childPayloadSummary.hasContent === true).length,
    markedWithThinking: projectedMessages.filter((message) => message.childPayloadSummary.hasThinking === true).length,
    markedMalformed: projectedMessages.filter((message) => !markerWellFormed(message)).length,
    markerOnTopLevelRows: messages.filter((message) => !message.parentToolCallId && message.childPayloadSummary).length,
    serializedMessageBytes: messages.reduce((sum, message) => sum + serializedBytes(message), 0),
    serializedChildBytes: childMessages.reduce((sum, message) => sum + serializedBytes(message), 0),
    serializedProjectedChildBytes: projectedMessages.reduce((sum, message) => sum + serializedBytes(message), 0),
    maxProjectedChildBytes: projectedMessages.reduce((max, message) => Math.max(max, serializedBytes(message)), 0),
    messageIds: compactIds,
    messageIdsCompacted: compactIds.length !== ids.length,
    historyContextIds: (session.historyContext ?? []).map((message) => message.id),
    historyRuns: session.historyRuns ?? null,
    taskRows,
  };
}

function onRequest(line) {
  let wire;
  try { wire = JSON.parse(line); } catch { return; }
  if (wire.id === undefined || wire.id === null) return;
  const event = { seq: ++seq, method: wire.method, params: wire.params, ...(perf ? { perfRequestedAtMs: Date.now(), perfRequestBytes: Buffer.byteLength(line, "utf8") } : {}) };
  pending.set(String(wire.id), event);
  logEvent({ kind: "request", ...event });
  const shouldHold = wire.method === "session.get" &&
    wire.params?.historyScope?.kind === "delegation" &&
    typeof wire.params?.messageBefore === "number" &&
    existsSync(gate);
  if (shouldHold) held.push(line);
  else child.stdin.write(line + "\\n");
}

function onResponse(line) {
  let wire;
  try { wire = JSON.parse(line); } catch { return; }
  if (wire.id === undefined || wire.id === null) return;
  const request = pending.get(String(wire.id));
  if (!request) return;
  pending.delete(String(wire.id));
  logEvent({
    kind: "response",
    seq: request.seq,
    method: request.method,
    params: request.params,
    ...(wire.error ? { error: wire.error } : { summary: summarize(request.method, request.params, wire.result) }),
    ...(perf && request.perfRequestedAtMs !== undefined ? { perf: { requestBytes: request.perfRequestBytes, responseBytes: Buffer.byteLength(line, "utf8"), roundTripMs: Date.now() - request.perfRequestedAtMs } } : {}),
  });
}

const child = spawn(real, [], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
if (perf && child.pid) { try { writeFileSync(hostPidPath, String(child.pid)); } catch {} }
const releaseHeld = setInterval(() => {
  if (existsSync(gate) || held.length === 0) return;
  for (const line of held.splice(0)) child.stdin.write(line + "\\n");
}, 10);
releaseHeld.unref();
process.stdin.setEncoding("utf8");
let inbound = "";
process.stdin.on("data", (chunk) => {
  inbound += chunk;
  const lines = inbound.split("\\n");
  inbound = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    onRequest(line);
  }
});
process.stdin.on("end", () => child.stdin.end());

child.stdout.setEncoding("utf8");
let outbound = "";
child.stdout.on("data", (chunk) => {
  outbound += chunk;
  const lines = outbound.split("\\n");
  outbound = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    onResponse(line);
    process.stdout.write(line + "\\n");
  }
});
child.stdout.on("end", () => {
  if (outbound) process.stdout.write(outbound + "\\n");
});
child.stderr.pipe(process.stderr);
child.on("exit", (code, signal) => { clearInterval(releaseHeld); process.exit(code ?? (signal ? 1 : 0)); });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => { try { child.kill(signal); } catch {} });
}
`,
  );
  chmodSync(path, 0o755);
  return { path, logPath, gatePath, hostPidPath: join(tempRoot, "host-child.pid") };
}

function freePort() {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

/** Minimal CDP client: evaluate, screenshot, console errors. */
async function connectDesktop(port, timeoutMs = 90_000) {
  const target = await until(
    async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find(
          (entry) =>
            entry.type === "page" &&
            entry.url.includes("index.html") &&
            !entry.url.includes("launcher") &&
            !entry.url.includes("plugin"),
        );
      } catch {
        return undefined;
      }
    },
    "Desktop CDP target",
    timeoutMs,
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.onopen = resolveOpen;
    ws.onerror = rejectOpen;
  });
  let sequence = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(
        message.params.exceptionDetails.exception?.description ??
          message.params.exceptionDetails.text,
      );
    }
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    ) {
      consoleErrors.push(
        message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "),
      );
    }
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      consoleErrors.push(message.params.entry.text);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolveCall, rejectCall) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(new Error(`CDP timeout ${method}`));
      }, 90_000);
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "renderer evaluation failed",
      );
    }
    return result.result.value;
  };
  const screenshot = async (name) => {
    const image = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifactDir, name), Buffer.from(image.data, "base64"));
  };
  return { ws, send, evaluate, screenshot, consoleErrors, exceptions, close: () => ws.close() };
}

async function until(check, label, timeoutMs = 20_000) {
  const started = performance.now();
  let last;
  while (performance.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  throw new Error(`timeout waiting for ${label}${last ? ` (${last.message})` : ""}`);
}


/**
 * The exact source and binary identity this run executes against.
 *
 * Recorded before the UI starts and again at the end, so a failure artifact
 * still names the tested HEAD and base instead of an empty or guessed field.
 * The base is the branch point this checkout was cut from, resolved from Git
 * rather than hardcoded; when no comparison ref exists, HEAD is the honest
 * bound and `baseRef` says so.
 */
function captureProvenance() {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const candidates = [
    process.env.PI_SCOPED_BASE_REF,
    "jorkey/integration",
    "origin/jorkey/integration",
    "origin/main",
  ].filter(Boolean);
  let base;
  let baseRef;
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: root,
        stdio: "ignore",
      });
      const merged = git(["merge-base", "HEAD", ref]);
      if (merged) {
        base = merged;
        baseRef = ref;
        break;
      }
    } catch {
      // Try the next comparison ref; a missing local branch is not fatal.
    }
  }
  if (!base) {
    base = head;
    baseRef = "HEAD (no comparison ref resolved)";
  }
  const status = execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" });
  const diff = execFileSync("git", ["diff", "--binary"], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  const untrackedFiles = execFileSync("git", ["ls-files", "-o", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    // The driver itself is not part of the product source being verified.
    .filter((file) => file !== "scripts/e2e-scoped-history-real-host.mjs")
    .sort();
  const untrackedHashes = untrackedFiles
    .map((file) => `${file} ${sha256(readFileSync(join(root, file)))}`)
    .join("\n");
  const rendererHtml = readFileSync(join(appDir, "out/renderer/index.html"), "utf8");
  const rendererEntry = rendererHtml.match(/src="\.\/assets\/([^"]+\.js)"/)?.[1] ?? "";
  return {
    head,
    base,
    baseRef,
    hostBinary: REAL_HOST,
    hostSha256: sha256(readFileSync(REAL_HOST)),
    rendererIndexSha256: sha256(readFileSync(join(appDir, "out/renderer/index.html"))),
    rendererEntry,
    rendererEntrySha256: rendererEntry
      ? sha256(readFileSync(join(appDir, "out/renderer/assets", rendererEntry)))
      : "",
    mainSha256: sha256(readFileSync(join(appDir, "out/main/index.js"))),
    root,
    appDir,
    worktreeStatusEntries: status.split("\n").filter(Boolean).length,
    untrackedFiles: untrackedFiles.length,
    // Tracked edits plus status: the dirty-diff identity of this checkout.
    worktreeStateSha256: createHash("sha256").update(diff).update(status).digest("hex"),
    // Full product-source fingerprint: HEAD, tracked edits, status, and the
    // contents of every untracked file.
    sourceSha256: createHash("sha256")
      .update(head)
      .update(diff)
      .update(status)
      .update(untrackedHashes)
      .digest("hex"),
  };
}

let tempRoot;
let lifecycle;
try {
tempRoot = await mkdtemp(join(tmpdir(), "pi-scoped-real-host-"));
lifecycle = new HarnessLifecycle({
  ownedDir: tempRoot,
  keep: keepFlagEnabled(process.env.PI_SCOPED_KEEP_TMP),
  label: "scoped-history-real-host",
});
lifecycle.installSignalHandlers();
const dataDir = join(tempRoot, "data");
const profileDir = join(tempRoot, "profile");
const homeDir = join(tempRoot, "home");
const workspace = join(tempRoot, "workspace");
for (const path of [dataDir, profileDir, homeDir, workspace]) mkdirSync(path, { recursive: true });
writeFileSync(join(workspace, "README.md"), "synthetic workspace for scoped history E2E\n");
const proxy = writeHostProxy(tempRoot);

const performanceProfile = {
  enabled: PERF_PROFILE,
  notes: PERF_PROFILE
    ? [
        "session.get duration/bytes are measured at the harness NDJSON proxy round-trip, not inside host-core.",
        "Initial display spans are click-to-first-contentful-row in the Electron renderer (poll-detected, ms resolution).",
        "ps samples cover only the two PIDs this harness spawned (Electron main, real host child); unavailable on Windows.",
        "No getRuntime surface exists; agent.getStatus is the existing read-only runtime-status call and cannot distinguish a materialized runtime from its default idle answer.",
      ]
    : [],
  initialMain: null,
  firstDelegationPage: null,
  agentGetStatus: null,
  processes: {},
};

const provenanceAtStart = captureProvenance();
const result = {
  testedSource: {
    ...provenanceAtStart,
    atStart: provenanceAtStart,
    atFinish: null,
    changedDuringRun: false,
  },
  environment: {
    platform: `${process.platform}-${process.arch}`,
    electron: electronBinary,
    profile: "temporary isolated profile",
    dataDir: "temporary synthetic data directory",
  },
  phases: {},
  evidence: {},
  ...(PERF_PROFILE ? { performanceProfile } : {}),
};

let desktop = null;
let desktopChild = null;
let trackedHost = null;
let desktopOutput = "";
let host = null;
let logCursor = 0;

function hostEvents(fromSeq, kind = "response") {
  if (!existsSync(proxy.logPath)) return [];
  const lines = readFileSync(proxy.logPath, "utf8").split("\n").filter(Boolean);
  return lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(
      (event) =>
        event &&
        event.kind === kind &&
        Number.isInteger(event.seq) &&
        event.seq >= fromSeq,
    );
}

function hostRequests(fromSeq) {
  return hostEvents(fromSeq, "request");
}

function lastSeq() {
  if (!existsSync(proxy.logPath)) return 0;
  const lines = readFileSync(proxy.logPath, "utf8").split("\n").filter(Boolean);
  let max = 0;
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event.kind === "request" && Number.isInteger(event.seq)) max = Math.max(max, event.seq);
    } catch {
      // A partially flushed line is not a request yet.
    }
  }
  return max;
}

function mark() {
  logCursor = lastSeq();
  return logCursor + 1;
}

function readsFor(fromSeq, predicate = () => true) {
  return hostEvents(fromSeq).filter(
    (event) => event.method === "session.get" && predicate(event),
  );
}

function perfSessionGet(event) {
  if (!PERF_PROFILE || !event?.perf) return null;
  return {
    seq: event.seq,
    historyScopeKind: event.params?.historyScope?.kind ?? null,
    projectChildPayloads: event.params?.projectChildPayloads ?? null,
    projectChildFacts: event.params?.projectChildFacts ?? null,
    mainDisplayProjection: event.summary?.mainDisplayProjection ?? null,
    factsRows: event.summary?.factsRows ?? null,
    serializedChildBytes: event.summary?.serializedChildBytes ?? null,
    serializedProjectedChildBytes: event.summary?.serializedProjectedChildBytes ?? null,
    projectedChildRows: event.summary?.projectedChildRows ?? null,
    requestBytes: event.perf.requestBytes,
    responseBytes: event.perf.responseBytes,
    roundTripMs: event.perf.roundTripMs,
    returnedRows: event.summary?.returnedRows ?? null,
    childRows: event.summary?.childRows ?? null,
  };
}

/** CPU/RSS for one harness-spawned PID only; never enumerates other processes. */
function perfProcessSample(pid) {
  if (!PERF_PROFILE || !Number.isInteger(pid) || process.platform === "win32") return null;
  try {
    const out = execFileSync("ps", ["-o", "%cpu=,rss=", "-p", String(pid)], { encoding: "utf8" }).trim();
    const [cpuPercent, rssKb] = out.split(/\s+/).map(Number);
    if (!Number.isFinite(cpuPercent) || !Number.isFinite(rssKb)) return null;
    return { pid, cpuPercent, rssBytes: rssKb * 1024 };
  } catch {
    return null;
  }
}

/** Real host PID: the proxy writes its own child's PID (perf mode only). */
function perfHostPid() {
  if (!PERF_PROFILE) return null;
  try {
    const pid = Number(readFileSync(proxy.hostPidPath, "utf8").trim());
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

function perfSampleProcesses(label) {
  if (!PERF_PROFILE) return;
  performanceProfile.processes[label] = {
    electronMain: perfProcessSample(desktopChild?.pid),
    rustHost: perfProcessSample(perfHostPid()),
  };
}

/**
 * Sample every commit that changes what the delegate list draws.
 *
 * The probe lives in the renderer, before the panel exists: it watches the
 * document for a `.subagent-transcript-list` appearing and then samples that
 * list's own commits - the rows drawn, and the mounted/loaded counts the pane
 * reports for that commit. It is a MutationObserver, not a poll, so a sample
 * belongs to exactly one commit and a window replacement is reported as a
 * replacement instead of being smeared into the batch that followed it.
 */
async function installHydrationProbe() {
  await desktop.evaluate(
    `(() => {
      if (globalThis.__scopedHydrationCommits) return 0;
      const commits = [];
      globalThis.__scopedHydrationCommits = commits;
      const observed = new WeakSet();
      // Row identity, not just counts: a replacement can land as a commit that
      // draws more rows than the window it replaced (a tiny live window becomes
      // a page's bounded first run), and a count alone would report that as
      // growth. Rows the new commit kept decide both: an interval that keeps
      // none of its previous rows is a replacement, and removed is what it
      // actually dropped.
      const readAnchor = (element) => {
        const scroller = element.closest(".subagent-transcript-scroll");
        if (!scroller) return { anchorId: null, anchorOffset: null };
        // A test may pin the probe to one reading row: every later commit then
        // reports that row's offset (null once the travelling slice has cut
        // it), instead of whichever row the reading line crosses next.
        const pinnedId = globalThis.__scopedProbeAnchorId ?? null;
        const top = scroller.getBoundingClientRect().top;
        if (pinnedId) {
          const pinned = element.querySelector('[data-message-id="' + pinnedId + '"]');
          return pinned
            ? { anchorId: pinnedId, anchorOffset: pinned.getBoundingClientRect().top - top }
            : { anchorId: pinnedId, anchorOffset: null };
        }
        const line = Math.min(120, scroller.clientHeight / 4);
        for (const row of Array.from(element.querySelectorAll("[data-message-id]"))) {
          const rect = row.getBoundingClientRect();
          if (rect.height === 0 || rect.bottom - top <= line) continue;
          return { anchorId: row.getAttribute("data-message-id"), anchorOffset: rect.top - top };
        }
        return { anchorId: null, anchorOffset: null };
      };
      const readList = (element) => ({
        rows: element.querySelectorAll("[data-message-id]").length,
        state: element.getAttribute("data-hydration-state"),
        mounted: Number(element.getAttribute("data-hydration-mounted") ?? "-1"),
        loaded: Number(element.getAttribute("data-hydration-loaded") ?? "-1"),
        ids: Array.from(element.querySelectorAll("[data-message-id]")).map((row) =>
          row.getAttribute("data-message-id"),
        ),
        ...readAnchor(element),
      });
      const attach = (element) => {
        if (observed.has(element)) return;
        observed.add(element);
        let previous = readList(element);
        commits.push({ attach: true, ...previous, added: 0, removed: 0, at: performance.now() });
        const sample = () => {
          const next = readList(element);
          if (next.rows === previous.rows && next.mounted === previous.mounted && next.state === previous.state) return;
          const previousIds = new Set(previous.ids);
          const retained = next.ids.filter((id) => previousIds.has(id)).length;
          commits.push({
            attach: false,
            ...next,
            added: Math.max(0, next.rows - retained),
            removed: Math.max(0, previous.rows - retained),
            at: performance.now(),
          });
          previous = next;
        };
        new MutationObserver(sample).observe(element, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-hydration-state", "data-hydration-mounted", "data-hydration-loaded"],
        });
      };
      const scan = () => {
        for (const element of document.querySelectorAll(".subagent-transcript-list")) attach(element);
      };
      scan();
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
      return 1;
    })()`,
  );
}

/**
 * Classify the sampled commits into window starts and batches.
 *
 * A window start is the first commit of a list plus every commit that kept
 * none of the rows the previous window drew (a replaced interval: a latest or
 * focus read, a chain change, a restart). Every other commit that grew the
 * mounted run is a batch, and the product-controlled claim is that each of
 * them stays inside one configured batch - there is no gesture, head entry,
 * wheel reach, focus, or latest read that mounts a page in one commit.
 */
async function readHydrationCommits() {
  const commits = await desktop.evaluate(
    `globalThis.__scopedHydrationCommits ? globalThis.__scopedHydrationCommits.slice() : null`,
  );
  const visibilityState = await desktop.evaluate("document.visibilityState");
  return { commits, visibilityState };
}

function summarizeHydrationCommits(commits, visibilityState) {
  assert(Array.isArray(commits) && commits.length > 0, "the renderer sampled delegate hydration commits");
  const samples = commits.map((commit, index) => ({
    index,
    attach: commit.attach === true,
    rows: commit.rows,
    added: commit.added,
    removed: commit.removed,
    state: commit.state,
    mounted: commit.mounted,
    loaded: commit.loaded,
    at: Math.round(commit.at),
    growth: commit.mounted - (index === 0 ? 0 : commits[index - 1].mounted),
  }));
  const windowStarts = samples.filter((sample) => sample.index === 0 || sample.attach || sample.removed > 0);
  const batches = samples.filter(
    (sample) => !windowStarts.includes(sample) && sample.removed === 0 && sample.growth > 0,
  );
  // Every window presents the bounded first run before any batch. A window can
  // open on the tiny live run that opened the pane before its page arrived, so
  // the bounded run is the first mount that reaches it rather than necessarily
  // the attach commit; a page smaller than the first run completes in one mount.
  const windows = windowStarts.map((start, order) => {
    const from = samples.indexOf(start);
    const next = windowStarts[order + 1];
    return samples.slice(from, next ? samples.indexOf(next) : samples.length);
  });
  const windowFirstRunMounts = windows.map((window) => {
    const loaded = window.reduce((max, sample) => Math.max(max, sample.loaded), 0);
    const expected = Math.min(SUBAGENT_ROW_WINDOW_FIRST_ROWS, loaded);
    return window.find((sample) => sample.mounted === expected)?.mounted ?? -1;
  });
  const hasBoundedFirstRun = samples.some(
    (sample) =>
      sample.loaded >= SUBAGENT_ROW_WINDOW_FIRST_ROWS + SUBAGENT_PAGE &&
      sample.mounted >= SUBAGENT_ROW_WINDOW_FIRST_ROWS &&
      sample.mounted <= SUBAGENT_MOUNTED_BOUND,
  );
  const hasRestartPageEvidence = samples.some(
    (sample) =>
      sample.state === "ready" &&
      sample.loaded >= SUBAGENT_PAGE &&
      sample.mounted > 0 &&
      sample.mounted <= Math.min(sample.loaded, SUBAGENT_MOUNTED_BOUND),
  );
  return {
    samples,
    windowStarts,
    batches,
    windowStartMounts: windowStarts.map((sample) => sample.mounted),
    windowFirstRunMounts,
    windowsWithoutFirstRun: windowFirstRunMounts.filter((mounted) => mounted < 0).length,
    maxBatchGrowth: batches.reduce((max, sample) => Math.max(max, sample.growth), 0),
    overStepBatches: batches.filter((sample) => sample.growth > SUBAGENT_ROW_WINDOW_STEP_ROWS),
    oversizedWindowStarts: windowStarts.filter(
      (sample) => sample.loaded > 0 && sample.mounted > Math.min(sample.loaded, SUBAGENT_MOUNTED_BOUND),
    ),
    overBoundCommits: samples.filter(
      (sample) => sample.loaded > 0 && sample.mounted > Math.min(sample.loaded, SUBAGENT_MOUNTED_BOUND),
    ),
    hasBoundedFirstRun,
    hasRestartPageEvidence,
    largestAdded: samples.reduce((max, sample) => Math.max(max, sample.added), 0),
    replacements: samples.filter((sample) => !sample.attach && sample.removed > 0).length,
    visibilityState,
    maxLoaded: samples.reduce((max, sample) => Math.max(max, sample.loaded), 0),
  };
}

/**
 * Assert the sampled commit shape for every product-controlled batch this run
 * produced. Nothing is filtered or excused: the head entry, each wheel reach,
 * the distant focus read, and the latest read all have to land inside one batch
 * per commit, and each replaced window has to start with the bounded first run.
 */
/**
 * Assert the sampled commit shape for one renderer lifecycle. The large-page
 * bounded-first-run evidence (loaded >= first rows + one page) belongs to the
 * first renderer, which paged the whole chain; the restarted renderer only
 * re-reads one tail page (500 + prompts), so it is asserted for a ready,
 * bounded page instead - never by borrowing the first renderer's samples as
 * if they were its own, and never by lowering the large-page threshold.
 */
function assertHydrationSummary(label, summary, { largePage = true } = {}) {
  assert.equal(
    summary.visibilityState,
    "visible",
    `${label}: the measured pane runs in a visible window (${summary.visibilityState})`,
  );
  assert.deepEqual(
    summary.overStepBatches.map((sample) => `${sample.mounted}@${sample.index}`),
    [],
    `${label}: no commit grows the mounted run by more than one batch`,
  );
  assert(
    summary.maxBatchGrowth <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
    `${label}: the largest batch commit is ${summary.maxBatchGrowth} rows (limit ${SUBAGENT_ROW_WINDOW_STEP_ROWS})`,
  );
  assert.deepEqual(
    summary.oversizedWindowStarts.map((sample) => `${sample.mounted}/${sample.loaded}@${sample.index}`),
    [],
    `${label}: every window start stays inside the DOM bound`,
  );
  assert.deepEqual(
    summary.overBoundCommits.map((sample) => `${sample.mounted}/${sample.loaded}@${sample.index}`),
    [],
    `${label}: no commit mounts past the DOM bound however large the loaded interval`,
  );
  assert(
    summary.largestAdded <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
    `${label}: no commit adds more than one batch of rows (largest ${summary.largestAdded})`,
  );
  if (largePage) {
    // A replacement may land on a full bounded slice, so a start is only
    // required to stay inside the bound; the bounded first run is still a
    // real mount on a long window, not just a budget.
    assert.equal(
      summary.hasBoundedFirstRun,
      true,
      `${label}: a long window presents the bounded first run inside the bound (window starts ${summary.windowStartMounts.join(",")}, max loaded ${summary.maxLoaded})`,
    );
  } else {
    assert.equal(
      summary.hasRestartPageEvidence,
      true,
      `${label}: the restarted panel loads a ready bounded page (window starts ${summary.windowStartMounts.join(",")}, max loaded ${summary.maxLoaded})`,
    );
  }
  return {
    samples: summary.samples.length,
    windowStarts: summary.windowStarts.length,
    windowStartMounts: summary.windowStartMounts,
    windowFirstRunMounts: summary.windowFirstRunMounts,
    batches: summary.batches.length,
    maxBatchGrowth: summary.maxBatchGrowth,
    largestAdded: summary.largestAdded,
    replacements: summary.replacements,
    visibilityState: summary.visibilityState,
    hasBoundedFirstRun: summary.hasBoundedFirstRun,
    hasRestartPageEvidence: summary.hasRestartPageEvidence,
    maxLoaded: summary.maxLoaded,
  };
}

async function hydrationBatchSummary() {
  const { commits, visibilityState } = await readHydrationCommits();
  return summarizeHydrationCommits(commits, visibilityState);
}

async function assertHydrationBatches(label, options) {
  return assertHydrationSummary(label, await hydrationBatchSummary(), options);
}

// Samples are renderer-local: a restarted renderer starts with an empty
// probe global, so the first renderer's commits are cached here, in the
// harness, before that renderer is stopped. The cache holds exactly what
// the probe sampled - no synthesized commits - and each lifecycle keeps
// its own summary so windows are never merged across a restart.
let firstRendererHydration = null;

async function cacheFirstRendererHydration() {
  const { commits, visibilityState } = await readHydrationCommits();
  const summary = summarizeHydrationCommits(commits, visibilityState);
  const batches = assertHydrationSummary(
    "the first renderer before restart",
    summary,
    { largePage: true },
  );
  firstRendererHydration = { commits, visibilityState, batches };
  return firstRendererHydration;
}

async function launchDesktop() {
  lifecycle.assertCanLaunch("desktop");
  const port = await freePort();
  desktopOutput = "";
  const env = e2eEnv({
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_DESKTOP_HOST_BIN: proxy.path,
    ELECTRON_RENDERER_URL: "",
    PI_DESKTOP_START_MAXIMIZED: "0",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    NO_PROXY: "127.0.0.1,localhost",
  });
  delete env.ELECTRON_RUN_AS_NODE;
  // Authoritative gate, immediately before the synchronous spawn: a
  // signal that landed during the freePort await must not let this
  // relaunch proceed under an in-flight cleanup. Spawning Electron also
  // spawns — indirectly, inside Electron Main — the host proxy and its
  // real host-core child; gating this spawn is what covers those.
  lifecycle.assertCanLaunch("desktop");
  desktopChild = spawn(
    electronBinary,
    [
      `--remote-debugging-port=${port}`,
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      `--user-data-dir=${profileDir}`,
      ".",
    ],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [desktopChild.stdout, desktopChild.stderr]) {
    stream.on("data", (chunk) => {
      desktopOutput += chunk;
    });
  }
  desktop = await connectDesktop(port);
  await until(
    () =>
      desktop.evaluate(
        'Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))',
      ),
    "desktop app shell ready",
    90_000,
  );
  // The commit probe has to exist before the panel's first commit, or the
  // bounded first mount it must measure would pass unseen.
  await installHydrationProbe();
  return port;
}

let desktopStopPromise = null;

/**
 * Reentrancy-safe: a signal cleanup that calls this while a normal
 * restart stop is still in flight joins the same promise instead of
 * seeing `desktopChild === null` and letting cleanup remove the temp
 * root under a child that has not exited yet.
 */
function stopDesktop() {
  if (!desktopStopPromise) {
    desktopStopPromise = (async () => {
      let closeError = null;
      try {
        desktop?.close();
      } catch (error) {
        closeError = error;
      }
      desktop = null;
      const child = desktopChild;
      desktopChild = null;
      await stopChildProcess(child);
      if (closeError) throw closeError;
    })().finally(() => {
      desktopStopPromise = null;
    });
  }
  return desktopStopPromise;
}

/**
 * Stop order is reverse registration. The seed/settlement host is not
 * registered here: it is tracked per launch (`trackedHost`, see the seed
 * and settlement phases) so a successful local stop unregisters it and a
 * failed one is retried by lifecycle cleanup.
 *
 * The desktop step owns only the Electron PID this harness spawned. The
 * host proxy and the real host-core child behind it are indirect
 * children: Electron stops them (the proxy also forwards
 * SIGTERM/SIGINT/SIGHUP to its child). If Electron does not exit,
 * `stopChildProcess` throws, this step fails, and the temp root is
 * retained rather than removed under a possibly-live indirect child.
 */
lifecycle.addStep(() => stopDesktop(), "desktop");

/**
 * Move the main transcript with a user-shaped gesture, not a bare scroll
 * event: history continuation only acts on offsets the reader produced, and
 * `markScrollGesture` reads a `wheel` on the transcript wrapper (a passive
 * listener on `.thread-wrap`) to tell a reader reach from a layout clamp.
 * Wheel, then offset, then scroll - in one task, so the gesture window
 * (200 ms) still covers the scroll event.
 */
async function mainScrollerScroll(position) {
  const target = position === "end" ? "s.scrollHeight" : position === "start" ? "0" : String(position);
  return desktop.evaluate(
    `(() => {
      const s = document.querySelector('[data-scroll-owner="transcript"]');
      if (!s) return false;
      const deltaY = ${position === "end" ? "600" : "-600"};
      s.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
      s.scrollTop = ${target};
      s.dispatchEvent(new Event("scroll", { bubbles: true }));
      return true;
    })()`,
  );
}

/**
 * Scroll growth plus paging takes several dispatched events: the mounted
 * window grows before the view asks for an older page. Repeat the event,
 * bounded, until the requested rows are mounted (and an older read, when
 * one is expected, has arrived).
 */
async function driveMainScroll({
  position = "start",
  fromSeq = null,
  untilTasks = [],
  deadlineMs = 30_000,
}) {
  const startedAt = Date.now();
  const trace = [];
  while (Date.now() - startedAt < deadlineMs) {
    const olderReads = fromSeq === null
      ? []
      : readsFor(fromSeq, (event) => event.summary?.historyScope?.kind === "main");
    const missing = [];
    for (const taskId of untilTasks) {
      const present = await desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${taskId}"]'))`,
      );
      if (!present) missing.push(taskId);
    }
    const olderReady = fromSeq === null || olderReads.length > 0;
    if (olderReady && missing.length === 0) return olderReads[0] ?? null;
    trace.push(
      await desktop.evaluate(
        `(() => {
          const s = document.querySelector('[data-scroll-owner="transcript"]');
          const rows = s ? Array.from(s.querySelectorAll('[data-message-id]')).map((row) => row.getAttribute('data-message-id')) : [];
          return {
            scrollTop: s ? Math.round(s.scrollTop) : null,
            scrollHeight: s ? Math.round(s.scrollHeight) : null,
            clientHeight: s ? Math.round(s.clientHeight) : null,
            rowCount: rows.length,
            first: rows[0] ?? null,
            last: rows[rows.length - 1] ?? null,
            oldestTaskPresent: rows.includes(${JSON.stringify(TASK_1)}),
            oldestTask: ${JSON.stringify(TASK_1)},
          };
        })()`,
      ),
    );
    if (trace.length > 30) trace.shift();
    await mainScrollerScroll(position);
    await delay(200);
  }
  const olderCount = fromSeq === null
    ? "n/a"
    : readsFor(fromSeq, (event) => event.summary?.historyScope?.kind === "main").length;
  const error = new Error(
    `main window never settled at ${position} (olderReads=${olderCount}, missing=${JSON.stringify(untilTasks)}, trace=${JSON.stringify(trace.slice(-6))})`,
  );
  error.trace = trace;
  throw error;
}

async function mainRowIds() {
  return desktop.evaluate(
    `Array.from(document.querySelectorAll('[data-scroll-owner="transcript"] [data-message-id]')).map((row) => row.getAttribute('data-message-id'))`,
  );
}

async function tabState() {
  return desktop.evaluate(
    `(() => {
      const surface = document.querySelector('.subagent-transcript-tab');
      const list = document.querySelector('.subagent-transcript-list');
      const scroller = document.querySelector('.subagent-transcript-scroll');
      const ids = list
        ? Array.from(list.querySelectorAll('[data-message-id]')).map((row) => row.getAttribute('data-message-id'))
        : [];
      const top = scroller?.getBoundingClientRect().top ?? 0;
      const line = Math.min(120, (scroller?.clientHeight ?? 0) / 4);
      let anchor = null;
      for (const row of Array.from(scroller?.querySelectorAll('[data-message-id]') ?? [])) {
        const rect = row.getBoundingClientRect();
        if (rect.height === 0 || rect.bottom - top <= line) continue;
        anchor = { id: row.getAttribute('data-message-id'), offset: rect.top - top };
        break;
      }
      const loading = document.querySelector('[data-testid="subagent-history-older-loading"]');
      const loadingLabel = loading?.querySelector('.subagent-transcript-earlier-label');
      const briefIds = ['${TASK_1}', '${TASK_2}', '${TASK_3}'];
      const briefNodes = Object.fromEntries(briefIds.map((id) => [id, list?.querySelector('[data-message-id="' + id + '"]') ?? null]));
      // Stability means the prompt row a settled state showed is still the same
      // node at the next settled state. A window replacement (focus read, jump)
      // legitimately unmounts and re-creates the row, so each observation
      // compares with its predecessor instead of the first node ever seen.
      const previousBriefs = globalThis.__scopedHistoryBriefs ?? {};
      const briefDomStability = Object.fromEntries(briefIds.map((id) => [
        id,
        Boolean(briefNodes[id] && (!previousBriefs[id] || previousBriefs[id] === briefNodes[id])),
      ]));
      globalThis.__scopedHistoryBriefs = { ...briefNodes };
      const promptRows = Array.from(list?.querySelectorAll('.message-row.user') ?? []);
      return {
        present: Boolean(surface),
        activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
        status: document.querySelector('.subagent-transcript-status')?.textContent ?? '',
        context: document.querySelector('[data-testid="subagent-metrics-context"]')?.textContent ?? '',
        rowIds: ids.filter((id) => id?.startsWith('child-')),
        messageIds: ids,
        taskBriefIds: ids.filter((id) => briefIds.includes(id)),
        userPromptIds: promptRows.map((row) => row.getAttribute('data-message-id')),
        userPromptTexts: promptRows.map((row) => row.textContent ?? ''),
        sameBriefDom: briefDomStability['${TASK_1}'],
        briefDomStability,
        anchor,
        hydrationState: list?.getAttribute('data-hydration-state') ?? null,
        hydrationLoaded: Number(list?.getAttribute('data-hydration-loaded') ?? '-1'),
        hydrationMounted: Number(list?.getAttribute('data-hydration-mounted') ?? '-1'),
        geometry: scroller ? {
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        } : null,
        loading: loading ? {
          present: true,
          height: loading.getBoundingClientRect().height,
          ariaHidden: loading.getAttribute('aria-hidden'),
          labelVisibility: loadingLabel ? getComputedStyle(loadingLabel).visibility : null,
          overflowAnchor: getComputedStyle(loading).overflowAnchor,
        } : { present: false },
        jump: Boolean(document.querySelector('.subagent-transcript-jump')),
        empty: Boolean(document.querySelector('[data-testid="subagent-history-empty"]')),
        failed: Boolean(document.querySelector('[data-testid="subagent-history-error"]')),
      };
    })()`,
  );
}

/**
 * Wait until the pane's mounted window settles over its loaded rows.
 *
 * The loaded interval is retained whole, but only a bounded slice of it is
 * in the DOM: the viewport band plus a bounded overscan, at most the row
 * window cap plus a separately standing prompt. A 500-row page reaching the
 * pane and that slice travelling to the reader are different moments, so
 * any assertion about a page's visible rows, order, prompts, or reading
 * anchor waits for this settled slice. `loaded > 0` and a non-empty bounded
 * slice keep the commit that applies a response - which still reports the
 * window it drew before - from satisfying the wait. What the loaded rows
 * are (counts, cursors, identity) is asserted from the RPC answers and
 * `hydrationLoaded` at each call site, never from DOM residency.
 */
async function awaitHydration(label) {
  await until(
    async () => {
      const tab = await tabState();
      return (
        tab.hydrationState === "ready" &&
        tab.hydrationLoaded > 0 &&
        tab.hydrationMounted > 0 &&
        tab.hydrationMounted <= Math.min(tab.hydrationLoaded, SUBAGENT_MOUNTED_BOUND) &&
        tab.rowIds.length > 0 &&
        tab.rowIds.length <= SUBAGENT_MOUNTED_BOUND &&
        new Set(tab.rowIds).size === tab.rowIds.length
      );
    },
    `the settled mounted window of ${label}`,
    30_000,
  );
}

function compactEvent(event) {
  return {
    seq: event.seq,
    method: event.method,
    params: event.params,
    summary: event.summary,
    error: event.error,
  };
}

function assertBriefDomStability(state, label) {
  for (const id of state.taskBriefIds) {
    assert.equal(state.briefDomStability[id], true, `${label} keeps the subagent brief DOM for ${id}`);
  }
}

/** Renderer errors captured before the large-payload flow stops the desktop. */
let largeRendererErrors = null;

/** Renderer errors captured before the delegation-runs flow stops the desktop. */
let delegationRunsRendererErrors = null;

/**
 * Delegation-runs flow (opt-in only, `PI_SCOPED_DELEGATION_RUNS=1`):
 * the real isolated renderer opens the separate ordinary settled
 * synthetic session from the sidebar; the sidecar proxy records the
 * actual renderer -> host `session.get` request and the shape of the
 * actual host response. Asserts, in order:
 *   1. request: the opening bounded-latest main read carries BOTH
 *      `delegationRuns:true` and `projectChildFacts:true` (and the
 *      established bounded-latest shape: main scope, shipped page
 *      size, 64 KiB content limit, no paging/around/announce cursor);
 *      it is the single first-open `session.get`, so no flag-absent
 *      legacy re-read satisfies the check.
 *   2. response echo: the proxy summary proves the host answer echoed
 *      `delegationRuns:true` (`delegationRunsEcho` with a named
 *      `delegationRunsMarkerSource`) for this ordinary eligible
 *      settled fixture. A requested-but-unmarked answer fails here;
 *      it is never relabelled as the optimized path.
 *   3. ordinary rendered view: the main transcript shows the root
 *      user row, the settled Task card and the tail row, carries run
 *      facts on the retained Task row, and renders no child row
 *      standalone.
 *   4. authoritative detail/load still works: clicking the Task card
 *      opens the delegation panel in the renderer and a direct host
 *      delegation-scoped read through the same proxy returns the
 *      original child rows with the authoritative report text.
 * Records into `result.phases.delegationRuns` /
 * `result.evidence.delegationRuns`; never alters the default or
 * large-payload expectations. Timings are observational.
 */
async function runDelegationRunsOpen({ mainFrom, clickedAtMs }) {
  assert(Number.isFinite(clickedAtMs), "delegation-runs mode records the sidebar click time");
  const firstRead = await until(
    () => readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main")[0],
    "the delegation-runs opening main-scoped read",
    120_000,
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="dr-tail-user"]'))`,
      ),
    "the delegation-runs tail row becomes visible",
    120_000,
  );
  const clickToVisibleMs = Date.now() - clickedAtMs;
  // (1) Actual renderer -> host request, recorded at the proxy.
  assert.equal(firstRead.params.id, DR_SESSION, "opening read targets the delegation-runs synthetic session");
  assert.equal(firstRead.params.historyScope.kind, "main", "opening read is main-scoped");
  assert.equal(firstRead.params.delegationRuns, true, "live opening read sends delegationRuns:true");
  assert.equal(firstRead.params.projectChildFacts, true, "live opening read sends projectChildFacts:true alongside delegationRuns:true");
  assert.equal(firstRead.params.messageLimit, MAIN_PAGE_SIZE, "opening read uses the shipped main page policy");
  assert.equal(firstRead.params.contentLimit, 64 * 1024, "opening read uses the established display content limit");
  assert.equal(firstRead.params.messageBefore, undefined, "the opening read is the transcript tail, not a page-in");
  assert.equal(firstRead.params.messageAround, undefined, "the opening read is latest, not an around read");
  assert.notEqual(firstRead.params.announceOrder, true, "announce reads never project");
  const firstOpenGets = hostEvents(mainFrom, "request").filter(
    (event) => event.method === "session.get" && event.seq <= firstRead.seq,
  );
  assert.equal(firstOpenGets.length, 1, "first open performs exactly one session.get before displaying");
  assert.equal(firstOpenGets[0].seq, firstRead.seq, "the single first-open session.get is the delegation-runs read");
  assert.equal(firstOpenGets[0].params.delegationRuns, true, "no delegationRuns-absent re-read during first open");
  assert.equal(firstOpenGets[0].params.projectChildFacts, true, "no projectChildFacts-absent re-read during first open");
  // (2) Actual host response echo, summarised by the proxy from the
  // unmodified NDJSON answer.
  assert.equal(firstRead.summary.delegationRunsEcho, true, "host response echoes delegationRuns:true for the ordinary eligible settled run");
  assert.equal(typeof firstRead.summary.delegationRunsMarkerSource, "string", "the delegationRuns echo names its exact response source");
  assert(["result.delegationRuns", "session.delegationRuns"].includes(firstRead.summary.delegationRunsMarkerSource), "the delegationRuns echo is the literal boolean field, not a discriminant or array");
  assert.equal(firstRead.summary.id, DR_SESSION, "response identity echoes the delegation-runs session");
  assert.deepEqual(firstRead.summary.historyScope, { kind: "main" }, "canonical main scope echoes");
  assert.equal(firstRead.summary.messageCount, DR_PHYSICAL_ROWS, "response keeps the physical message count");
  assert.equal(firstRead.summary.messageStart, 0, "response keeps the legacy physical start cursor");
  assert.equal(firstRead.summary.messageEnd, DR_PHYSICAL_ROWS, "response keeps the legacy physical end cursor");
  assert.equal(firstRead.summary.hasMoreBefore, false, "the whole ordinary fixture fits the opening page");
  assert.equal(firstRead.summary.hasMoreAfter, false, "the opening page is the transcript tail");
  // (3) Ordinary rendered view.
  const facts = firstRead.summary.factsByTaskId?.[DR_TASK];
  assert(facts, "the retained Task row carries folded child-run facts");
  assert.equal(facts.firstAgentName, "explorer", "folded facts name the child agent");
  assert.equal(facts.hasRunFacts, true, "omitted children contribute run facts");
  assert.equal(facts.hasAnswer, true, "omitted assistant children contribute an answer");
  assert.deepEqual(firstRead.summary.factsTaskIds, [DR_TASK], "facts ride only on the ordinary settled Task row");
  const mainIds = await mainRowIds();
  assert(mainIds.includes("dr-root-user"), "the root ordinary row renders");
  assert(mainIds.includes(DR_TASK), "the settled Task card renders in the ordinary main view");
  assert(mainIds.includes("dr-tail-user"), "the tail ordinary row renders");
  // Every non-final eligible child is omitted from the ordinary view.
  // The run's final assistant row may be retained by the independent
  // path as a recovery-critical row, so it is the one child allowed to
  // stand in the page; all others must be absent standalone.
  assert(
    !mainIds.some((id) => DR_CHILD_IDS.includes(id) && id !== DR_LAST_CHILD_ID),
    "no non-final eligible child renders standalone in the ordinary main view",
  );
  const sessionGet = perfSessionGet(firstRead);
  assert(sessionGet, "delegation-runs mode records main-page NDJSON bytes/RTT at the proxy");
  performanceProfile.delegationRunsMain = { clickToVisibleMs, sessionGet };
  perfSampleProcesses("afterDelegationRunsDisplay");
  await desktop.screenshot("01-delegation-runs-main.png");
  // (4a) Authoritative detail/load in the renderer: the Task card opens
  // its own delegation panel page with the original child rows.
  const panelFrom = mark();
  const panelClickedAtMs = Date.now();
  let taskClicked = false;
  const clickDeadlineMs = Date.now() + 90_000;
  let attempt = 0;
  while (!taskClicked && Date.now() < clickDeadlineMs) {
    const fraction = [0.55, 0.35, 0.7, 0.15, 0.85, 0][attempt % 6];
    taskClicked = await desktop.evaluate(
      `(() => {
        const button = document.querySelector('[data-message-id="${DR_TASK}"] button.subagent-task-card');
        if (button) { button.click(); return true; }
        const s = document.querySelector('[data-scroll-owner="transcript"]');
        if (s) {
          s.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -600 }));
          s.scrollTop = Math.round((s.scrollHeight - s.clientHeight) * ${fraction});
          s.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
        return false;
      })()`,
    );
    attempt += 1;
    if (!taskClicked) await delay(400);
  }
  assert(taskClicked, "the ordinary settled Task card mounts and accepts a click");
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the delegation-runs delegation tab",
    60_000,
  );
  const firstPanelRead = await until(
    () => readsFor(panelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the delegation-runs panel's first delegation-scoped read",
    120_000,
  );
  assert.equal(firstPanelRead.params.historyScope.id, DR_DELEGATION, "panel read scopes to the ordinary delegation");
  assert.notEqual(firstPanelRead.params.delegationRuns, true, "delegation reads never send the delegationRuns opt-in");
  assert.notEqual(firstPanelRead.params.projectChildFacts, true, "delegation reads never send the facts projection opt-in");
  assert.equal(firstPanelRead.summary.historyScope.id, DR_DELEGATION, "canonical delegation identity echoes");
  await until(
    async () => {
      const tab = await tabState();
      return tab.hydrationState === "ready" && tab.messageIds.includes(DR_LAST_CHILD_ID);
    },
    "the delegation-runs panel's settled slice",
    60_000,
  );
  const panelTab = await tabState();
  assert.equal(panelTab.activeTabId, `subagent:${DR_DELEGATION}`);
  assert.equal(panelTab.empty, false, "the delegation panel is not empty");
  assert.equal(panelTab.failed, false, "the delegation panel did not fail to load");
  for (const childId of DR_CHILD_IDS) {
    assert(panelTab.messageIds.includes(childId), `the authoritative panel load carries ${childId}`);
  }
  await until(
    () =>
      desktop.evaluate(
        `(() => { const text = document.querySelector('.subagent-transcript-tab')?.textContent ?? ''; return text.includes(${JSON.stringify(DR_CHILD_TOKEN)}); })()`,
      ),
    "the delegation panel renders the original authoritative child text",
    60_000,
  );
  const clickToPanelVisibleMs = Date.now() - panelClickedAtMs;
  await desktop.screenshot("02-delegation-runs-panel.png");
  delegationRunsRendererErrors = {
    consoleErrors: desktop.consoleErrors.slice(),
    exceptions: desktop.exceptions.slice(),
  };
  result.evidence.consoleErrorsDelegationRuns = delegationRunsRendererErrors;
  await stopDesktop();
  // (4b) Authoritative detail/load directly against the host through
  // the same proxy: the delegation-scoped read returns every original
  // child row verbatim, independent of the rendered panel above.
  lifecycle.assertCanLaunch("delegation-runs control host");
  const controlHost = new Host(proxy.path, dataDir);
  const trackedControlHost = lifecycle.trackHost(controlHost, "delegation-runs-control-host");
  const controlFrom = mark();
  let controlError;
  let controlResult;
  try {
    await controlHost.start();
    controlResult = await controlHost.call(
      "session.get",
      {
        id: DR_SESSION,
        messageLimit: SUBAGENT_PAGE,
        contentLimit: 64 * 1024,
        historyScope: { kind: "delegation", id: DR_DELEGATION },
      },
      120_000,
    );
  } catch (error) {
    controlError = error;
  }
  try {
    await trackedControlHost.stop();
  } catch (stopError) {
    if (!controlError) {
      controlError = stopError;
    } else {
      console.error(
        `[scoped-history-real-host] delegation-runs control host stop failed (primary error preserved; lifecycle cleanup will retry): ${stopError?.stack ?? String(stopError)}`,
      );
    }
  }
  if (controlError) throw controlError;
  const controlEvent = await until(
    () => readsFor(controlFrom, (candidate) => candidate.params?.id === DR_SESSION)[0],
    "the direct authoritative delegation control read",
    30_000,
  );
  assert.equal(controlEvent.summary.projectedChildRows, 0, "authoritative delegation read never projects");
  assert.deepEqual(controlEvent.summary.historyContextIds, [DR_TASK], "authoritative delegation read keeps the Task brief as context");
  const controlMessages = controlResult.session?.messages ?? [];
  assert.deepEqual(
    controlMessages.map((row) => row.id),
    DR_CHILD_IDS,
    "authoritative delegation read returns every original child row in order",
  );
  const authoritativeLastChild = controlMessages.find((row) => row.id === DR_LAST_CHILD_ID);
  assert(authoritativeLastChild, "authoritative delegation read carries the last child row");
  assert.equal(authoritativeLastChild.parentToolCallId, DR_CALL, "authoritative last child keeps its Task ownership");
  assert.equal(
    authoritativeLastChild.content,
    `${DR_REPORT} ${DR_CHILD_TOKEN}`,
    "authoritative delegation read preserves the original child text exactly",
  );
  result.phases.delegationRuns = {
    read: compactEvent(firstRead),
    domRows: mainIds.length,
    taskRowObservedInMainDom: mainIds.includes(DR_TASK),
    panelRead: compactEvent(firstPanelRead),
    panelTab: {
      activeTabId: panelTab.activeTabId,
      messageIds: panelTab.messageIds,
      hydrationLoaded: panelTab.hydrationLoaded,
      hydrationMounted: panelTab.hydrationMounted,
      empty: panelTab.empty,
      failed: panelTab.failed,
    },
    delegationControlRead: compactEvent(controlEvent),
  };
  result.evidence.delegationRuns = {
    session: DR_SESSION,
    physicalRows: DR_PHYSICAL_ROWS,
    childRows: DR_CHILD_IDS.length,
    request: {
      delegationRuns: firstRead.params.delegationRuns ?? null,
      projectChildFacts: firstRead.params.projectChildFacts ?? null,
      historyScope: firstRead.params.historyScope ?? null,
      messageLimit: firstRead.params.messageLimit ?? null,
    },
    responseEcho: {
      delegationRunsEcho: firstRead.summary.delegationRunsEcho ?? false,
      delegationRunsMarkerSource: firstRead.summary.delegationRunsMarkerSource ?? null,
      mainDisplayProjection: firstRead.summary.mainDisplayProjection ?? null,
    },
    observed: {
      returnedRows: firstRead.summary.returnedRows,
      childRowsInMainPage: firstRead.summary.childRows,
      factsRows: firstRead.summary.factsRows,
      clickToVisibleMs,
      panelClickToVisibleMs: clickToPanelVisibleMs,
    },
    sessionGet,
    panel: {
      returnedRows: firstPanelRead.summary.returnedRows,
      childRows: firstPanelRead.summary.childRows,
      note: "panel bytes/RTT are intentionally not recorded; main-page bytes/RTT only",
    },
    authoritativeDetail: {
      childIds: controlMessages.map((row) => row.id),
      lastChildContentMatches: authoritativeLastChild.content === `${DR_REPORT} ${DR_CHILD_TOKEN}`,
    },
  };
}

/**
 * Large-payload flow (opt-in only): measure the cold first open of the
 * fixture session with the candidate projected main read, open its Task
 * panel page, then run same-fixture legacy/candidate controls in fresh
 * host processes through the same proxy (warm pair on the seeded data
 * directory, cold legacy on a fresh temporary directory). Controls run
 * only after the cold measurement, so they cannot contaminate it.
 * Records into `result.phases.largePayload` / `result.evidence.largePayload`
 * and returns to the shared finalization below; it never writes the
 * result artifact itself. Timings are observational (no latency assert);
 * row counts, cursors, child order, and the >=95% child-bulk removal
 * versus the cold legacy control are asserted deterministically.
 */
async function runLargePayloadOpen({ mainFrom, clickedAtMs }) {
  assert(Number.isFinite(clickedAtMs), "large-payload mode records the sidebar click time");
  const firstRead = await until(
    () => readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main")[0],
    "the large-payload opening main-scoped read",
    120_000,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${LARGE_TAIL_MESSAGE_ID}"]'))`),
    "the large-payload tail row becomes visible",
    120_000,
  );
  const clickToVisibleMs = Date.now() - clickedAtMs;
  // Candidate compatibility: the live renderer normally sends the
  // bounded-latest-main projection opt-ins. The live renderer sends BOTH
  // `projectChildPayloads: true` and `projectChildFacts: true`; the Host
  // contract is facts-first/exclusive, so the opening read is the facts
  // projection: eligible span children are omitted, their facts ride on
  // the retained Task row, and no payload markers survive. Cursors and
  // the physical `messageCount` are exactly the legacy page's. The
  // retained set is computed from this fixture with the independent
  // oracle (100 counted rows + any structural/unsupported rows the
  // contract preserves; this fixture preserves none beyond the counted
  // rows). The legacy 1427-row page remains the separate flag-absent
  // golden asserted by the warm/cold legacy controls below — it is not
  // the candidate expectation any more.
  const largeOracle = expectedChildRunFacts(largePayloadMessages());
  const largeFacts = largeOracle.factsByCallId[LARGE_CALL_ID];
  assert(largeFacts, "large fixture oracle folds facts onto its single Task call");
  const expectedChildDigest = createHash("sha256")
    .update(Array.from({ length: LARGE_CHILD_ROWS }, (_, index) => `large-child-${index}`).join("\n"))
    .digest("hex");
  assert.equal(firstRead.params.historyScope.kind, "main");
  assert.equal(firstRead.params.projectChildPayloads, true, "live bounded-latest-main read sends projectChildPayloads:true (candidate request)");
  assert.equal(firstRead.params.projectChildFacts, true, "live bounded-latest-main read sends projectChildFacts:true (renderer sends both flags)");
  assert.notEqual(firstRead.params.announceOrder, true, "announce reads never project");
  assert.equal(firstRead.params.messageLimit, MAIN_PAGE_SIZE, "opening read uses the shipped main page policy");
  assert.equal(firstRead.params.contentLimit, 64 * 1024);
  assert.equal(firstRead.params.messageBefore, undefined, "the opening read is the transcript tail, not a page-in");
  assert.equal(firstRead.params.messageAround, undefined, "the opening read is latest, not an around read");
  assert.equal(firstRead.summary.mainDisplayProjection, "childRunFacts", "live candidate applies the facts projection (both flags: facts win exclusively)");
  assert.equal(firstRead.summary.returnedRows, largeOracle.retainedIds.length, "candidate returns exactly the oracle retained rows (100 counted top-level rows; no span child survives)");
  assert.equal(firstRead.summary.returnedRows - firstRead.summary.childRows, LARGE_TOP_LEVEL_ROWS, "candidate keeps exactly the fixture's 100 counted top-level rows");
  assert.equal(
    firstRead.summary.childRows,
    largeOracle.retainedIds.filter((id) => id.startsWith("large-child-")).length,
    "candidate child rows are exactly the structural/unsupported rows the oracle preserves (none in this fixture)",
  );
  assert.equal(firstRead.summary.messageCount, LARGE_PHYSICAL_ROWS, "candidate keeps the physical message count (omitted children still counted)");
  assert.equal(firstRead.summary.messageStart, 0, "candidate keeps the legacy physical start cursor");
  assert.equal(firstRead.summary.messageEnd, LARGE_PHYSICAL_ROWS, "candidate keeps the legacy physical end cursor");
  assert.equal(firstRead.summary.hasMoreBefore, false, "candidate keeps the legacy hasMoreBefore cursor");
  assert.equal(firstRead.summary.hasMoreAfter, false, "the opening page is the transcript tail");
  assert.equal(firstRead.summary.projectedChildRows, 0, "facts projection carries no payload markers (precedence is exclusive, not layered)");
  assert.equal(firstRead.summary.markedWithContent, 0, "facts candidate reports no payload content markers");
  assert.equal(firstRead.summary.markedWithThinking, 0, "facts candidate reports no payload thinking markers");
  assert.equal(firstRead.summary.markedMalformed, 0, "no malformed payload markers on the facts page");
  assert.equal(firstRead.summary.markerOnTopLevelRows, 0, "top-level rows are preserved unmarked by payload projection");
  assert.deepEqual(firstRead.summary.factsTaskIds, [LARGE_TASK_MESSAGE_ID], "facts ride only on the fixture's single retained Task row");
  assert.equal(firstRead.summary.factsRows, 1, "exactly one Task row carries folded facts");
  const mainIds = await mainRowIds();
  assert(mainIds.includes(LARGE_TAIL_MESSAGE_ID), "the newest top-level row renders");
  assert(!mainIds.some((id) => id.startsWith("large-child-")), "no span child renders standalone in main");
  const sessionGet = perfSessionGet(firstRead);
  assert(sessionGet, "large-payload mode records main-page NDJSON bytes/RTT at the proxy");
  // No unnecessary legacy re-read during first open: exactly one
  // session.get (the flagged candidate read) precedes its answer.
  const firstOpenGets = hostEvents(mainFrom, "request").filter(
    (event) => event.method === "session.get" && event.seq <= firstRead.seq,
  );
  assert.equal(firstOpenGets.length, 1, "first open performs exactly one session.get before displaying");
  assert.equal(firstOpenGets[0].seq, firstRead.seq, "the single first-open session.get is the candidate read");
  assert.equal(firstOpenGets[0].params.projectChildPayloads, true, "no flag-absent legacy re-read during first open");
  assert.equal(firstOpenGets[0].params.projectChildFacts, true, "no facts-absent re-read during first open (renderer sends both flags)");
  const layoutPath = join(dataDir, "sessions", `${LARGE_SESSION}.jsonl.layout`);
  const coldLayoutPersisted = existsSync(layoutPath);
  const announceSeedRequestsBeforeFirstRead = hostEvents(mainFrom, "request").filter(
    (event) => event.method === "session.announceSeed" && event.seq < firstRead.seq,
  ).length;
  performanceProfile.largePayloadMain = {
    clickToVisibleMs,
    sessionGet,
    layout: {
      coldLayoutPersisted,
      note: "cold = neither the desktop host process nor the on-disk layout cache held this session before the click; the read itself persists the layout",
    },
  };
  perfSampleProcesses("afterLargePayloadDisplay");
  await desktop.screenshot("01-large-payload-main.png");

  // Task card -> delegation panel page (rows only; bytes/RTT are main-only).
  const panelFrom = mark();
  const panelClickedAtMs = Date.now();
  let taskClicked = false;
  const clickDeadlineMs = Date.now() + 90_000;
  let attempt = 0;
  while (!taskClicked && Date.now() < clickDeadlineMs) {
    const fraction = [0.55, 0.35, 0.7, 0.15, 0.85, 0][attempt % 6];
    taskClicked = await desktop.evaluate(
      `(() => {
        const button = document.querySelector('[data-message-id="${LARGE_TASK_MESSAGE_ID}"] button.subagent-task-card');
        if (button) { button.click(); return true; }
        const s = document.querySelector('[data-scroll-owner="transcript"]');
        if (s) {
          s.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -600 }));
          s.scrollTop = Math.round((s.scrollHeight - s.clientHeight) * ${fraction});
          s.dispatchEvent(new Event("scroll", { bubbles: true }));
        }
        return false;
      })()`,
    );
    attempt += 1;
    if (!taskClicked) await delay(400);
  }
  assert(taskClicked, "the large Task card mounts and accepts a click after scrolling the main window");
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the large delegation tab",
    60_000,
  );
  const firstPanelRead = await until(
    () => readsFor(panelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the large panel's first delegation-scoped read",
    120_000,
  );
  assert.equal(firstPanelRead.params.historyScope.id, LARGE_DELEGATION_ID);
  assert.equal(firstPanelRead.params.messageLimit, SUBAGENT_PAGE, "panel read uses the shipped subagent page policy");
  assert.equal(firstPanelRead.params.contentLimit, 64 * 1024);
  assert.equal(firstPanelRead.summary.historyScope.id, LARGE_DELEGATION_ID, "canonical delegation identity echoes");
  assert.deepEqual(firstPanelRead.summary.historyContextIds, [LARGE_TASK_MESSAGE_ID], "the single Task brief answers as context");
  assert.equal(firstPanelRead.summary.returnedRows, SUBAGENT_PAGE, "the panel tail page is bounded by the subagent page policy");
  assert.equal(firstPanelRead.summary.childRows, firstPanelRead.summary.returnedRows, "the panel page carries only child rows");
  assert.equal(firstPanelRead.summary.hasMoreBefore, true, "older children remain beyond the first panel page");
  assert.equal(firstPanelRead.summary.hasMoreAfter, false, "the panel page is the chain tail");
  assert.notEqual(firstPanelRead.params.projectChildPayloads, true, "delegation reads never send the projection opt-in");
  assert.equal(firstPanelRead.summary.projectedChildRows, 0, "delegation page carries no projected markers or empty stubs");
  assert.equal(firstPanelRead.summary.markerOnTopLevelRows, 0, "delegation page carries no marker on any row");
  await until(
    async () => {
      const tab = await tabState();
      return tab.hydrationState === "ready" && tab.messageIds.includes(LARGE_LAST_CHILD_ID);
    },
    "the large panel's settled tail slice",
    60_000,
  );
  const panelTab = await tabState();
  assert.equal(panelTab.activeTabId, `subagent:${LARGE_DELEGATION_ID}`);
  assert.equal(panelTab.empty, false);
  assert.equal(panelTab.failed, false);
  await until(
    () => desktop.evaluate(`(() => { const text = document.querySelector('.subagent-transcript-tab')?.textContent ?? ''; return text.includes('child 1326') && text.includes('c'.repeat(200)); })()`),
    "the large panel renders the original last-child text",
    60_000,
  );
  const clickToPanelVisibleMs = Date.now() - panelClickedAtMs;
  await desktop.screenshot("02-large-payload-panel.png");

  largeRendererErrors = {
    consoleErrors: desktop.consoleErrors.slice(),
    exceptions: desktop.exceptions.slice(),
  };
  result.evidence.consoleErrorsLargePayload = largeRendererErrors;
  await stopDesktop();

  // Post-measurement controls (never during the cold first open): fresh
  // host processes through the same proxy, so NDJSON bytes and the
  // summarized aggregates match the live read's measurement exactly.
  // Warm pair = seeded dataDir (layout persisted by the cold read);
  // cold legacy = freshly seeded temp dataDir with no persisted layout.
  const fixtureById = new Map(largePayloadMessages().map((row) => [row.id, row]));
  // One precise equivalence: candidate and legacy agree on cursors
  // and the physical `messageCount` only. Candidate rows/facts are
  // asserted separately above; the legacy (flag-absent) golden is
  // asserted on its own rows/digest below. Comparing full page shapes
  // across modes would bake the payload-page expectation back in.
  const candidateCursorShape = (summary) => ({
    messageCount: summary.messageCount,
    messageStart: summary.messageStart,
    messageEnd: summary.messageEnd,
    hasMoreBefore: summary.hasMoreBefore,
    hasMoreAfter: summary.hasMoreAfter,
  });
  async function proxySessionGet(controlDataDir, params, label) {
    // Gate + track synchronously before start: no await between them, so
    // a signal cleanup cannot begin in between and miss this host.
    lifecycle.assertCanLaunch("control host");
    const controlHost = new Host(proxy.path, controlDataDir);
    const trackedControlHost = lifecycle.trackHost(controlHost, "control-host");
    const fromSeq = mark();
    let outcome;
    let primaryError;
    try {
      await controlHost.start();
      const controlResult = await controlHost.call("session.get", params, 120_000);
      const event = await until(
        () => readsFor(fromSeq, (candidate) => candidate.params?.id === params.id)[0],
        label,
        30_000,
      );
      outcome = { event, messages: controlResult.session?.messages ?? [] };
    } catch (error) {
      primaryError = error;
    }
    try {
      await trackedControlHost.stop();
    } catch (stopError) {
      // The registration is retained: lifecycle cleanup retries this
      // stop, and a failed retry retains the temp root and fails the
      // run. A body error already in flight stays primary.
      if (!primaryError) {
        primaryError = stopError;
      } else {
        console.error(
          `[scoped-history-real-host] control host stop failed (primary error preserved; lifecycle cleanup will retry): ${stopError?.stack ?? String(stopError)}`,
        );
      }
    }
    if (primaryError) throw primaryError;
    return outcome;
  }
  const liveMainParams = {
    id: LARGE_SESSION,
    messageLimit: MAIN_PAGE_SIZE,
    contentLimit: 64 * 1024,
    historyScope: { kind: "main" },
  };
  const warmLegacy = await proxySessionGet(dataDir, liveMainParams, "the warm legacy main control read");
  // Legacy golden, asserted first and on its own terms: the flag-absent
  // page is the full 1427-row span. It is the baseline the candidate's
  // cursors/messageCount must match — not the candidate's row shape.
  assert.equal(warmLegacy.event.summary.returnedRows, LARGE_PHYSICAL_ROWS, "warm legacy golden: 100 top-level rows plus every span child");
  assert.equal(warmLegacy.event.summary.childRows, LARGE_CHILD_ROWS, "warm legacy golden: every span child present");
  assert.equal(warmLegacy.event.summary.childOrderDigest, expectedChildDigest, "warm legacy golden: child count and order");
  assert.equal(warmLegacy.event.summary.mainDisplayProjection, null, "warm legacy golden: no facts discriminant");
  assert.equal(warmLegacy.event.summary.factsRows, 0, "warm legacy golden: no facts on any row");
  assert.deepEqual(candidateCursorShape(warmLegacy.event.summary), candidateCursorShape(firstRead.summary), "legacy and live candidate agree on cursors and physical messageCount (rows/facts differ by contract)");
  assert.equal(warmLegacy.event.summary.projectedChildRows, 0, "flag-absent warm control is never projected (legacy handling)");
  assert.equal(warmLegacy.messages.some((row) => row.childPayloadSummary), false, "warm legacy control carries no marker on any row");
  assert.equal(
    warmLegacy.messages.find((row) => row.id === LARGE_LAST_CHILD_ID)?.content,
    fixtureById.get(LARGE_LAST_CHILD_ID).content,
    "warm legacy control carries the original child text verbatim",
  );
  const warmCandidate = await proxySessionGet(
    dataDir,
    { ...liveMainParams, projectChildPayloads: true },
    "the warm candidate main control read",
  );
  assert.deepEqual(candidateCursorShape(warmCandidate.event.summary), candidateCursorShape(warmLegacy.event.summary), "warm payload candidate keeps the warm legacy page's cursors and physical count");
  assert.equal(warmCandidate.event.summary.projectedChildRows, LARGE_CHILD_ROWS, "warm candidate control projects every span child");
  assert.equal(warmCandidate.event.summary.markedWithContent, LARGE_CHILD_ROWS, "warm candidate markers report content for every child");
  assert.equal(warmCandidate.event.summary.markedWithThinking, LARGE_THINKING_CHILDREN, "warm candidate markers report thinking only for the fixture's thinking children");
  assert.equal(warmCandidate.event.summary.markedMalformed, 0, "warm candidate markers are well-formed");
  assert.equal(warmCandidate.event.summary.markerOnTopLevelRows, 0, "warm candidate leaves top-level rows unmarked");
  const legacyById = new Map(warmLegacy.messages.map((row) => [row.id, row]));
  let semanticViolations = 0;
  let notSmallerViolations = 0;
  for (const row of warmCandidate.messages.filter((candidate) => candidate.parentToolCallId)) {
    const legacy = legacyById.get(row.id);
    if (
      !legacy ||
      row.role !== legacy.role ||
      row.parentToolCallId !== legacy.parentToolCallId ||
      row.agentName !== legacy.agentName ||
      row.toolName !== legacy.toolName ||
      row.toolCallId !== legacy.toolCallId ||
      row.toolStatus !== legacy.toolStatus
    ) {
      semanticViolations += 1;
    }
    if (
      !legacy ||
      Buffer.byteLength(JSON.stringify(row), "utf8") >= Buffer.byteLength(JSON.stringify(legacy), "utf8")
    ) {
      notSmallerViolations += 1;
    }
  }
  assert.equal(semanticViolations, 0, "projected children keep their semantic facts (role, ownership, agent, tool identity)");
  assert.equal(notSmallerViolations, 0, "every projected child row is actually smaller than its legacy original");
  const candidateTaskRow = warmCandidate.messages.find((row) => row.id === LARGE_TASK_MESSAGE_ID);
  const legacyTaskRow = legacyById.get(LARGE_TASK_MESSAGE_ID);
  assert.equal(candidateTaskRow?.childPayloadSummary, undefined, "the top-level Task row is preserved unprojected");
  assert.equal(candidateTaskRow?.childRunFacts, undefined, "payload-only candidate carries no facts (facts are the exclusive both-flags/live mode)");
  assert.deepEqual(candidateTaskRow?.toolResult, legacyTaskRow?.toolResult, "top-level Task card facts (delegation handle, status, usage figures) survive projection verbatim");
  // Bounded delegation control: the panel contract. Its `contentLimit`
  // is a per-field display cap, so the 80 KiB tool detail legitimately
  // arrives as a 64 KiB-total preview: the exact fixture prefix of
  // 65536 - 69 chars plus the host's display-truncation marker (see the
  // assertion below) — assert prefix/length
  // (as booleans/lengths, never dumping tens of KB on failure), no
  // marker, and row identity. The uncapped control below then proves
  // the original detail is preserved exactly when no cap is requested.
  const delegationControl = await proxySessionGet(
    dataDir,
    {
      id: LARGE_SESSION,
      messageLimit: SUBAGENT_PAGE,
      contentLimit: 64 * 1024,
      historyScope: { kind: "delegation", id: LARGE_DELEGATION_ID },
    },
    "the direct bounded delegation control read",
  );
  assert.equal(delegationControl.event.summary.projectedChildRows, 0, "delegation control read never projects");
  assert.equal(delegationControl.messages.some((row) => row.childPayloadSummary), false, "delegation control carries no marker or empty stub on any row");
  assert.deepEqual(delegationControl.event.summary.historyContextIds, [LARGE_TASK_MESSAGE_ID], "delegation control keeps the Task brief as context");
  assert.equal(
    delegationControl.messages.find((row) => row.id === LARGE_LAST_CHILD_ID)?.content,
    fixtureById.get(LARGE_LAST_CHILD_ID).content,
    "the independent delegation surface carries the original child text exactly",
  );
  const fixtureLastTool = fixtureById.get(LARGE_LAST_TOOL_CHILD_ID);
  const fixtureToolText = fixtureLastTool.toolResult.content;
  const boundedToolRow = delegationControl.messages.find((row) => row.id === LARGE_LAST_TOOL_CHILD_ID);
  const boundedToolText = boundedToolRow?.toolResult?.content ?? "";
  assert.equal(boundedToolRow?.id, LARGE_LAST_TOOL_CHILD_ID, "bounded delegation preview keeps the tool row identity");
  assert.equal(boundedToolRow?.parentToolCallId, fixtureLastTool.parentToolCallId, "bounded delegation preview keeps the tool row ownership");
  assert.equal(boundedToolRow?.toolName, fixtureLastTool.toolName, "bounded delegation preview keeps the tool name");
  assert.equal(boundedToolRow?.toolCallId, fixtureLastTool.toolCallId, "bounded delegation preview keeps the tool call identity");
  assert.equal(boundedToolRow?.childPayloadSummary, undefined, "bounded delegation preview carries no marker");
  // Host display-cap shape (sessions.rs `truncate_display_text`): total
  // stays at the limit — head of `limit - marker.length` chars plus the
  // marker itself. ASCII fixture, so chars equal bytes here.
  const displayTruncationMarker =
    "\n\n[truncated for display; the full content remains in the transcript]";
  const expectedBoundedToolText =
    fixtureToolText.slice(0, 64 * 1024 - displayTruncationMarker.length) + displayTruncationMarker;
  assert.equal(
    boundedToolText.length,
    64 * 1024,
    "bounded delegation preview totals the 64 KiB contentLimit including the truncation marker (length=" + boundedToolText.length + ")",
  );
  assert.equal(
    boundedToolText === expectedBoundedToolText,
    true,
    "bounded delegation preview is the exact fixture prefix (65536-69=" + (64 * 1024 - displayTruncationMarker.length) + " chars) plus the display-truncation marker (length=" + boundedToolText.length + ")",
  );
  // Uncapped delegation control: same scope/page/fixture through the
  // same helper, but no `contentLimit`, so no display cap applies.
  const delegationFullControl = await proxySessionGet(
    dataDir,
    {
      id: LARGE_SESSION,
      messageLimit: SUBAGENT_PAGE,
      historyScope: { kind: "delegation", id: LARGE_DELEGATION_ID },
    },
    "the direct uncapped delegation control read",
  );
  assert.deepEqual(
    delegationFullControl.messages.map((row) => row.id),
    delegationControl.messages.map((row) => row.id),
    "uncapped delegation control returns the same page rows as the bounded control",
  );
  assert.equal(delegationFullControl.event.summary.projectedChildRows, 0, "uncapped delegation control never projects");
  assert.equal(delegationFullControl.messages.some((row) => row.childPayloadSummary), false, "uncapped delegation control carries no marker or empty stub on any row");
  const fullToolRow = delegationFullControl.messages.find((row) => row.id === LARGE_LAST_TOOL_CHILD_ID);
  const fullToolText = fullToolRow?.toolResult?.content ?? "";
  assert.equal(fullToolRow?.id, LARGE_LAST_TOOL_CHILD_ID, "uncapped delegation control keeps the tool row identity");
  assert.equal(fullToolRow?.toolCallId, fixtureLastTool.toolCallId, "uncapped delegation control keeps the tool call identity");
  assert.equal(fullToolRow?.childPayloadSummary, undefined, "uncapped delegation control carries no marker");
  assert.equal(
    fullToolText.length,
    fixtureToolText.length,
    "uncapped delegation control returns the full 80 KiB tool detail length (length=" + fullToolText.length + ")",
  );
  assert.equal(
    fullToolText === fixtureToolText,
    true,
    "uncapped delegation control preserves the original 80 KiB tool detail exactly (length=" + fullToolText.length + ")",
  );
  const coldLegacyDataDir = join(tempRoot, "legacy-cold-data");
  mkdirSync(coldLegacyDataDir, { recursive: true });
  lifecycle.assertCanLaunch("cold seed host");
  const coldSeedHost = new Host(REAL_HOST, coldLegacyDataDir);
  const trackedColdSeedHost = lifecycle.trackHost(coldSeedHost, "cold-seed-host");
  let coldSeedPrimaryError;
  try {
    await coldSeedHost.start();
    await coldSeedHost.call("workspace.set", { path: workspace });
    const coldImport = await coldSeedHost.call(
      "session.import",
      { session: summary(LARGE_SESSION, "Large payload fixture", 0), messages: largePayloadMessages() },
      120_000,
    );
    assert.equal(coldImport.imported, true, "cold legacy control fixture imported");
  } catch (error) {
    coldSeedPrimaryError = error;
  }
  try {
    await trackedColdSeedHost.stop();
  } catch (stopError) {
    // Retained registration: lifecycle cleanup retries; a failed retry
    // retains the temp root and fails the run (see proxySessionGet).
    if (!coldSeedPrimaryError) {
      coldSeedPrimaryError = stopError;
    } else {
      console.error(
        `[scoped-history-real-host] cold seed host stop failed (primary error preserved; lifecycle cleanup will retry): ${stopError?.stack ?? String(stopError)}`,
      );
    }
  }
  if (coldSeedPrimaryError) throw coldSeedPrimaryError;
  assert(
    !existsSync(join(coldLegacyDataDir, "sessions", LARGE_SESSION + ".jsonl.layout")),
    "cold legacy control starts with no persisted layout",
  );
  const coldLegacy = await proxySessionGet(coldLegacyDataDir, liveMainParams, "the cold legacy main control read");
  assert.deepEqual(candidateCursorShape(coldLegacy.event.summary), candidateCursorShape(firstRead.summary), "cold legacy and live candidate agree on cursors and physical messageCount");
  assert.equal(coldLegacy.event.summary.returnedRows, LARGE_PHYSICAL_ROWS, "cold legacy golden: full physical span");
  assert.equal(coldLegacy.event.summary.childOrderDigest, expectedChildDigest, "cold legacy golden: child order");
  assert.equal(coldLegacy.event.summary.projectedChildRows, 0, "flag-absent cold control is never projected (legacy handling)");
  assert.equal(coldLegacy.messages.some((row) => row.childPayloadSummary), false, "cold legacy control carries no marker on any row");
  // Bulk, on the new-mode candidate: the live facts read omits every
  // eligible child, so its serialized child bytes are the (zero, for
  // this fixture) retained-child bytes. The >=95% removal claim is
  // measured against the cold legacy golden's child bytes — the same
  // threshold, now on total response bulk as well, because there are
  // no marked child rows left to measure. The payload-only warm
  // candidate above keeps its own per-row smaller/95%-style evidence
  // via the semantic loop; the live candidate is not required to
  // satisfy the payload-mode marker assertions.
  const bulkRemovalRatioVsColdLegacy =
    1 - firstRead.summary.serializedChildBytes / coldLegacy.event.summary.serializedChildBytes;
  assert(
    bulkRemovalRatioVsColdLegacy >= LARGE_PROJECTED_EXPECTED.minBulkRemovalRatio,
    "facts candidate removes >=95% of serialized child bulk versus the same-fixture cold legacy control (ratio=" +
      bulkRemovalRatioVsColdLegacy.toFixed(4) +
      ")",
  );
  const liveCandidateChildBytes = firstRead.summary.serializedChildBytes;
  const liveCandidateTotalBytes = firstRead.summary.serializedMessageBytes;
  const coldLegacyTotalBytes = coldLegacy.event.summary.serializedMessageBytes;
  const bulkRemovalRatioTotalVsColdLegacy =
    coldLegacyTotalBytes > 0 ? 1 - liveCandidateTotalBytes / coldLegacyTotalBytes : 0;
  assert(
    bulkRemovalRatioTotalVsColdLegacy >= LARGE_PROJECTED_EXPECTED.minBulkRemovalRatio,
    "facts candidate removes >=95% of total serialized page bulk versus the cold legacy control (ratio=" +
      bulkRemovalRatioTotalVsColdLegacy.toFixed(4) +
      ")",
  );
  assert.equal(
    firstRead.summary.maxProjectedChildBytes,
    0,
    "facts candidate carries no payload-projected child rows (max projected child bytes is 0)",
  );
  const bulkComparison = {
    candidateChildBytes: liveCandidateChildBytes,
    coldLegacyChildBytes: coldLegacy.event.summary.serializedChildBytes,
    warmLegacyChildBytes: warmLegacy.event.summary.serializedChildBytes,
    warmCandidateChildBytes: warmCandidate.event.summary.serializedChildBytes,
    bulkRemovalRatioVsColdLegacy,
    bulkRemovalRatioTotalVsColdLegacy,
    liveResponseBytes: sessionGet.responseBytes,
    coldLegacyResponseBytes: coldLegacy.event.perf?.responseBytes ?? null,
    source:
      "same-run controls through the harness proxy after the cold live measurement: warm legacy golden + payload-only warm candidate pair on the seeded data directory, delegation control on the seeded data directory, cold legacy on a freshly seeded temporary data directory with no persisted layout; live candidate = both flags (facts exclusive), payload-only control = projectChildPayloads alone, absent flags = legacy golden",
  };
  // --- `projectChildFacts` contract (real Host, same synthetic sessions) ---
  // Alongside the payload assertions above, the same
  // bounded-main page is requested with `projectChildFacts: true`: eligible
  // cold child rows are omitted and their per-call facts ride on the
  // retained Task rows (`mainDisplayProjection: "childRunFacts"`). The
  // oracle is the independent test-side fold in
  // `scripts/e2e/child-facts-fixture.mjs` (canonical renderer semantics),
  // cross-checked against hand-pinned expectations for the structural
  // fixture; no production Host helper is used. This proves the Host query
  // contract only: Main flag forwarding and renderer consumption are not
  // claimed here; Main coupling is frozen out of this run.
  const factsDataDir = join(tempRoot, "childfacts-data");
  mkdirSync(factsDataDir, { recursive: true });
  const factsSeedHost = new Host(REAL_HOST, factsDataDir);
  let factsEvidence = null;
  try {
    await factsSeedHost.start();
    await factsSeedHost.call("workspace.set", { path: workspace });
    const factsImport = await factsSeedHost.call(
      "session.import",
      { session: summary(FACTS_SESSION, "Child facts fixture", 0), messages: structuralFactsMessages() },
      120_000,
    );
    assert.equal(factsImport.imported, true, "child-facts structural fixture imported");
    for (const childCount of FACTS_SCALE_COUNTS) {
      const scaleImport = await factsSeedHost.call(
        "session.import",
        { session: summary(scaleSessionId(childCount), `Child facts scale ${childCount}`, 0), messages: scaleFactsMessages(childCount) },
        120_000,
      );
      assert.equal(scaleImport.imported, true, `child-facts scale-${childCount} fixture imported`);
    }
    const factsGet = async (params) =>
      (await factsSeedHost.call("session.get", params, 120_000)).session;
    const cursorOf = (sessionDetail) => ({
      messageCount: sessionDetail.messageCount,
      messageStart: sessionDetail.messageStart,
      messageEnd: sessionDetail.messageEnd,
      hasMoreBefore: sessionDetail.hasMoreBefore,
      hasMoreAfter: sessionDetail.hasMoreAfter,
    });
    const unmarked = (sessionDetail) =>
      sessionDetail.mainDisplayProjection === undefined &&
      sessionDetail.messages.every(
        (row) => row.childRunFacts === undefined && row.childPayloadSummary === undefined,
      );
    async function assertFactsIneffective(label, params) {
      const opted = await factsGet({ ...params, projectChildFacts: true });
      const plain = await factsGet(params);
      assert(unmarked(opted), `${label}: opted-in read stays unmarked`);
      assert.deepEqual(
        opted.messages.map((row) => row.id),
        plain.messages.map((row) => row.id),
        `${label}: opted-in read returns the same rows`,
      );
      assert.deepEqual(cursorOf(opted), cursorOf(plain), `${label}: cursors unchanged`);
      return opted;
    }
    // Structural session: full page vs oracle vs opted-in facts page.
    const structuralParams = {
      id: FACTS_SESSION,
      messageLimit: 100,
      contentLimit: 64 * 1024,
      historyScope: { kind: "main" },
    };
    const structuralFull = await factsGet(structuralParams);
    assert.equal(
      structuralFull.messageCount,
      FACTS_STRUCTURAL_EXPECTED.physicalRows,
      "structural full page: messageCount is the physical original",
    );
    assert.equal(
      structuralFull.messages.length,
      FACTS_STRUCTURAL_EXPECTED.physicalRows,
      "structural full page: every physical row present",
    );
    assert(unmarked(structuralFull), "structural full page: unmarked");
    assert.deepEqual(
      structuralFull.messages.map((row) => row.id),
      structuralFactsMessages().map((row) => row.id),
      "structural full page: rows in fixture order",
    );
    const oracle = expectedChildRunFacts(structuralFull.messages);
    assert.deepEqual(
      oracle.retainedIds,
      FACTS_STRUCTURAL_EXPECTED.retainedIds,
      "test oracle matches the hand-pinned retained set (nested/legacy/ambiguous/unsupported preserved)",
    );
    assert.deepEqual(
      oracle.omittedIds,
      FACTS_STRUCTURAL_EXPECTED.omittedIds,
      "test oracle matches the hand-pinned omitted set",
    );
    const oracleFactsByTaskId = {};
    for (const [taskId, callId] of Object.entries(oracle.taskCallById)) {
      if (oracle.factsByCallId[callId]) oracleFactsByTaskId[taskId] = oracle.factsByCallId[callId];
    }
    assert.deepEqual(
      oracleFactsByTaskId,
      FACTS_STRUCTURAL_EXPECTED.factsByTaskId,
      "test oracle matches the hand-pinned facts (firstAgentName/hasRunFacts/hasAnswer/latestUsage ledger)",
    );
    const structuralOpted = await factsGet({ ...structuralParams, projectChildFacts: true });
    assert.equal(
      structuralOpted.mainDisplayProjection,
      "childRunFacts",
      "opted-in bounded main read: applied projection is marked only here",
    );
    assert.deepEqual(
      cursorOf(structuralOpted),
      cursorOf(structuralFull),
      "facts page keeps cursors and the physical messageCount",
    );
    assert.equal(
      structuralOpted.messageCount,
      FACTS_STRUCTURAL_EXPECTED.physicalRows,
      "facts page: messageCount remains the physical original",
    );
    assert.deepEqual(
      structuralOpted.messages.map((row) => row.id),
      oracle.retainedIds,
      "Host retained set equals the oracle retained set",
    );
    assert.equal(
      structuralOpted.messages.some((row) => row.childPayloadSummary !== undefined),
      false,
      "facts projection never marks payload redaction",
    );
    const structuralById = new Map(structuralFull.messages.map((row) => [row.id, row]));
    const factsSeenByTaskId = {};
    for (const row of structuralOpted.messages) {
      const expectedFacts = oracle.factsByCallId[oracle.taskCallById[row.id]];
      if (expectedFacts) {
        assert.deepEqual(row.childRunFacts, expectedFacts, `Host facts on ${row.id} equal the oracle`);
        factsSeenByTaskId[row.id] = row.childRunFacts;
        const { childRunFacts, ...taskRest } = row;
        assert.deepEqual(
          taskRest,
          structuralById.get(row.id),
          `retained Task ${row.id} is unchanged besides its facts`,
        );
      } else {
        assert.equal(row.childRunFacts, undefined, `no facts ride on ${row.id}`);
        assert.deepEqual(
          row,
          structuralById.get(row.id),
          `retained row ${row.id} is identical to the full page`,
        );
      }
    }
    assert.deepEqual(
      factsSeenByTaskId,
      FACTS_STRUCTURAL_EXPECTED.factsByTaskId,
      "Host facts equal the hand-pinned facts",
    );
    // Same session through the payload projection already asserted above:
    // every row stays, no facts are attached.
    const payloadOpted = await factsGet({ ...structuralParams, projectChildPayloads: true });
    assert.equal(
      payloadOpted.mainDisplayProjection,
      undefined,
      "payload projection carries no facts discriminant",
    );
    assert(
      payloadOpted.messages.every((row) => row.childRunFacts === undefined),
      "payload projection carries no facts on any row",
    );
    assert.deepEqual(
      payloadOpted.messages.map((row) => row.id),
      structuralFull.messages.map((row) => row.id),
      "payload projection keeps every row of the same page",
    );
    assert.deepEqual(
      cursorOf(payloadOpted),
      cursorOf(structuralFull),
      "payload projection keeps the same cursors",
    );
    const payloadProjectedRows = payloadOpted.messages.filter((row) => row.childPayloadSummary);
    assert(payloadProjectedRows.length > 0, "payload projection marks span children on the same session");
    for (const row of payloadProjectedRows) {
      assert.equal(typeof row.childPayloadSummary.hasContent, "boolean", "payload marker hasContent is boolean");
      assert.equal(typeof row.childPayloadSummary.hasThinking, "boolean", "payload marker hasThinking is boolean");
    }
    // The two projections are disjoint on this page: a row reduced by the
    // payload projection is never a facts candidate in the oracle fold
    // (the legacy handle-less chain is not payload-projected, so it may
    // still be a facts candidate — that is the published split).
    const payloadFactCandidates = new Set(
      expectedChildRunFacts(payloadOpted.messages).omittedIds,
    );
    assert(
      payloadProjectedRows.every((row) => !payloadFactCandidates.has(row.id)),
      "oracle: payload-reduced rows are never facts candidates",
    );
    // Combined flags, exactly as the frozen renderer sends them on an
    // eligible cold read (`session-slice.ts` spreads both
    // `projectChildPayloads: true` and `projectChildFacts: true`; Main
    // forwards both to the Host). The contract is facts-first/exclusive:
    // when both flags are set the answer is the facts projection —
    // marker `childRunFacts`, eligible rows omitted, no payload markers
    // left behind — identical to the facts-alone read above. Running
    // payload redaction first would mark the eligible children, the
    // facts fold skips already-reduced rows, and the combined read would
    // silently degrade to a payload page with no facts marker.
    const combinedOpted = await factsGet({
      ...structuralParams,
      projectChildPayloads: true,
      projectChildFacts: true,
    });
    assert.equal(
      combinedOpted.mainDisplayProjection,
      "childRunFacts",
      "combined flags: facts projection is applied and marked",
    );
    assert.deepEqual(
      combinedOpted.messages.map((row) => row.id),
      oracle.retainedIds,
      "combined flags: eligible rows omitted exactly as facts-alone",
    );
    assert.deepEqual(
      combinedOpted.messages,
      structuralOpted.messages,
      "combined flags: identical page to the facts-alone read",
    );
    assert.equal(
      combinedOpted.messages.some((row) => row.childPayloadSummary !== undefined),
      false,
      "combined flags: no payload-reduced rows survive in a facts page",
    );
    assert.deepEqual(
      cursorOf(combinedOpted),
      cursorOf(structuralFull),
      "combined flags: cursors and physical messageCount preserved",
    );
    const combinedScale = await factsGet({
      id: scaleSessionId(100),
      messageLimit: 100,
      contentLimit: 64 * 1024,
      historyScope: { kind: "main" },
      projectChildPayloads: true,
      projectChildFacts: true,
    });
    assert.equal(
      combinedScale.mainDisplayProjection,
      "childRunFacts",
      "combined flags on scale-100: facts projection applied (payload-first would starve the fold)",
    );
    assert.deepEqual(
      combinedScale.messages.map((row) => row.id),
      [scaleId(100, "root"), scaleId(100, "task"), scaleId(100, "tail")],
      "combined flags on scale-100: no O(child) rows survive",
    );
    // The flag is applied only on the bounded latest main shape. Every
    // other Host read shape stays unmarked with identical rows/cursors:
    // unscoped full (edit/model/context reads), legacy physical, older
    // main page, around/search, announcement order, unbounded main, and
    // delegation-scoped reads.
    const ineffectiveLabels = [];
    const ineffective = async (label, params) => {
      ineffectiveLabels.push(label);
      return assertFactsIneffective(label, params);
    };
    await ineffective("unscoped full", { id: FACTS_SESSION });
    await ineffective("legacy physical bounded", { id: FACTS_SESSION, messageLimit: 10 });
    await ineffective("main older page", { ...structuralParams, messageBefore: 5 });
    await ineffective("main around", {
      id: FACTS_SESSION,
      messageLimit: 10,
      messageAround: "f-c-fill-250",
      historyScope: { kind: "main" },
    });
    await ineffective("main announce order", { ...structuralParams, announceOrder: true });
    await ineffective("main unbounded", { id: FACTS_SESSION, historyScope: { kind: "main" } });
    const delegationPage = await ineffective("delegation scoped", {
      id: FACTS_SESSION,
      messageLimit: SUBAGENT_PAGE,
      historyScope: { kind: "delegation", id: FACTS_DELEGATION_MAIN },
    });
    await ineffective("delegation older page", {
      id: FACTS_SESSION,
      messageLimit: SUBAGENT_PAGE,
      messageBefore: delegationPage.messageStart,
      historyScope: { kind: "delegation", id: FACTS_DELEGATION_MAIN },
    });
    for (const [label, flag] of [["false flag", false], ["string flag", "true"]]) {
      const flaggedRead = await factsGet({ ...structuralParams, projectChildFacts: flag });
      assert(unmarked(flaggedRead), `${label}: only literal true applies the projection`);
      assert.deepEqual(
        flaggedRead.messages.map((row) => row.id),
        structuralFull.messages.map((row) => row.id),
        `${label}: legacy rows returned`,
      );
    }
    // Fork copies the transcript server-side: its answer and follow-up
    // reads are full and unmarked, omitted child bodies included.
    const forkResult = await factsSeedHost.call(
      "session.fork",
      { sessionId: FACTS_SESSION, title: "Child facts fork control" },
      120_000,
    );
    const forkSession = forkResult.session;
    assert(forkSession && forkSession.id !== FACTS_SESSION, "fork creates a new session");
    assert.equal(forkSession.mainDisplayProjection, undefined, "fork answer is unmarked");
    assert.equal(
      forkSession.messages.length,
      FACTS_STRUCTURAL_EXPECTED.physicalRows,
      "fork copies the full physical transcript",
    );
    assert(
      forkSession.messages.every((row) => row.childRunFacts === undefined),
      "fork carries no facts markers",
    );
    const forkEvidence = assertForkCarriesSource({
      sourceRows: structuralFull.messages,
      forkRows: forkSession.messages,
      sourceCompactions: structuralFull.compactions ?? [],
      forkCompactions: forkSession.compactions ?? [],
      sourceSessionId: FACTS_SESSION,
      forkSessionId: forkSession.id,
      tokenBody: `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body`,
    });
    assert(unmarked(await factsGet({ id: forkSession.id })), "fork follow-up full read is unmarked");
    // Writers reject facts-carrying rows (including a forged marker on an
    // ordinary row) before anything is persisted.
    async function assertWriterRejects(label, method, params) {
      let rejected = null;
      try {
        await factsSeedHost.call(method, params, 120_000);
      } catch (error) {
        rejected = error;
      }
      assert(rejected, `${label}: writer rejects facts-carrying rows`);
      assert.equal(
        rejected.errorCode ?? rejected.rpc?.data?.errorCode,
        "INVALID_PARAMS",
        `${label}: rejection is INVALID_PARAMS`,
      );
    }
    const factsTaskRow = structuralOpted.messages.find((row) => row.id === "f-task-main");
    await assertWriterRejects("session.appendMessage", "session.appendMessage", {
      sessionId: FACTS_SESSION,
      message: factsTaskRow,
    });
    await assertWriterRejects("session.replaceMessages", "session.replaceMessages", {
      sessionId: FACTS_SESSION,
      messages: structuralOpted.messages,
    });
    const forgedRows = structuredClone(structuralOpted.messages);
    delete forgedRows.find((row) => row.id === "f-task-main").childRunFacts;
    forgedRows.find((row) => row.id === "f-root").childRunFacts = {
      hasRunFacts: true,
      hasAnswer: false,
    };
    await assertWriterRejects("session.replaceMessages forged", "session.replaceMessages", {
      sessionId: FACTS_SESSION,
      messages: forgedRows,
    });
    await assertWriterRejects("session.saveInflightMessage", "session.saveInflightMessage", {
      sessionId: FACTS_SESSION,
      message: factsTaskRow,
    });
    await assertWriterRejects("session.import forged", "session.import", {
      session: summary("childfacts-forged-import", "Forged import", 0),
      messages: [forgedRows.find((row) => row.id === "f-root")],
    });
    const afterWriters = await factsGet(structuralParams);
    assert.deepEqual(
      afterWriters.messages.map((row) => row.id),
      structuralFull.messages.map((row) => row.id),
      "rejected writes left the transcript untouched",
    );
    assert.equal(
      afterWriters.messageCount,
      FACTS_STRUCTURAL_EXPECTED.physicalRows,
      "rejected writes left the physical count untouched",
    );
    // Scale: the projected page is only the counted top-level rows at
    // every child count — no O(child) eligible rows survive.
    const scaleEvidence = [];
    for (const childCount of FACTS_SCALE_COUNTS) {
      const params = {
        id: scaleSessionId(childCount),
        messageLimit: 100,
        contentLimit: 64 * 1024,
        historyScope: { kind: "main" },
      };
      const fullScale = await factsGet(params);
      assert.equal(fullScale.messageCount, childCount + 3, `scale ${childCount}: physical count`);
      assert.equal(fullScale.messages.length, childCount + 3, `scale ${childCount}: full page rows`);
      assert(unmarked(fullScale), `scale ${childCount}: full page unmarked`);
      const scaleOracle = expectedChildRunFacts(fullScale.messages);
      assert.deepEqual(
        scaleOracle.retainedIds,
        [scaleId(childCount, "root"), scaleId(childCount, "task"), scaleId(childCount, "tail")],
        `scale ${childCount}: oracle retained set is the counted rows`,
      );
      assert.equal(scaleOracle.omittedIds.length, childCount, `scale ${childCount}: oracle omits every child`);
      const optedScale = await factsGet({ ...params, projectChildFacts: true });
      assert.equal(
        optedScale.mainDisplayProjection,
        "childRunFacts",
        `scale ${childCount}: applied projection marked`,
      );
      assert.deepEqual(
        optedScale.messages.map((row) => row.id),
        [scaleId(childCount, "root"), scaleId(childCount, "task"), scaleId(childCount, "tail")],
        `scale ${childCount}: projected page has no O(child) eligible rows`,
      );
      assert.deepEqual(
        cursorOf(optedScale),
        cursorOf(fullScale),
        `scale ${childCount}: cursors preserved`,
      );
      assert.equal(
        optedScale.messageCount,
        childCount + 3,
        `scale ${childCount}: messageCount remains the physical original`,
      );
      const scaleTask = optedScale.messages.find((row) => row.id === scaleId(childCount, "task"));
      assert.deepEqual(
        scaleTask.childRunFacts,
        scaleOracle.factsByCallId[`call-scale-${childCount}`],
        `scale ${childCount}: Host facts equal the oracle`,
      );
      const { childRunFacts: scaleFacts, ...scaleTaskRest } = scaleTask;
      assert.deepEqual(
        scaleTaskRest,
        fullScale.messages.find((row) => row.id === scaleId(childCount, "task")),
        `scale ${childCount}: Task row unchanged besides facts`,
      );
      scaleEvidence.push({
        childRows: childCount,
        retainedRows: optedScale.messages.length,
        messageCount: optedScale.messageCount,
        firstAgentName: scaleTask.childRunFacts.firstAgentName ?? null,
        hasRunFacts: scaleTask.childRunFacts.hasRunFacts,
        hasAnswer: scaleTask.childRunFacts.hasAnswer,
        latestUsageOperationId: scaleTask.childRunFacts.latestUsage?.operationId ?? null,
      });
    }
    // Roundtrip: a chain-scoped read of the session whose children the
    // facts page omitted still pages through the whole chain (>500 rows
    // at the shipped subagent page size) and returns original bodies.
    // Host-only proof of query access; no Main/renderer coupling claimed.
    const roundtripIds = [];
    let roundtripPages = 0;
    let roundtripBefore;
    let tokenBody = null;
    for (;;) {
      const pageParams = {
        id: FACTS_SESSION,
        messageLimit: SUBAGENT_PAGE,
        historyScope: { kind: "delegation", id: FACTS_DELEGATION_MAIN },
        ...(roundtripBefore === undefined ? {} : { messageBefore: roundtripBefore }),
      };
      const page = await factsGet(pageParams);
      assert(unmarked(page), "delegation roundtrip page is unmarked");
      assert.equal(typeof page.messageStart, "number", "delegation page carries its physical cursor");
      roundtripPages += 1;
      assert(roundtripPages <= 20, "delegation roundtrip terminates");
      for (const row of page.messages) {
        roundtripIds.push(row.id);
        if (row.id === "f-c-fill-250") tokenBody = row.content;
      }
      if (!page.hasMoreBefore) break;
      assert(page.messageStart > 0, "delegation cursor advances toward the head");
      roundtripBefore = page.messageStart;
    }
    assert.equal(
      new Set(roundtripIds).size,
      roundtripIds.length,
      "delegation roundtrip pages are disjoint",
    );
    assert.equal(
      tokenBody,
      `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body`,
      "scoped history of an omitted child returns its original body",
    );
    factsEvidence = {
      structural: {
        physicalRows: FACTS_STRUCTURAL_EXPECTED.physicalRows,
        retainedRows: structuralOpted.messages.length,
        omittedRows: FACTS_STRUCTURAL_EXPECTED.omittedIds.length,
        factsByTaskId: factsSeenByTaskId,
        payloadProjectedRows: payloadProjectedRows.length,
        combinedFlagsMatchFactsAlone:
          combinedOpted.mainDisplayProjection === "childRunFacts" &&
          combinedOpted.messages.length === oracle.retainedIds.length,
      },
      scale: scaleEvidence,
      ineffectiveShapes: ineffectiveLabels,
      writerRejections: [
        "session.appendMessage",
        "session.replaceMessages",
        "session.replaceMessages forged",
        "session.saveInflightMessage",
        "session.import forged",
      ],
      fork: forkEvidence,
      delegationRoundtrip: {
        pages: roundtripPages,
        rowsCollected: roundtripIds.length,
        tokenRowBodyMatches: tokenBody === `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body`,
      },
      scopeNote:
        "Host contract only: Main flag forwarding (session-ipc/session.getLatestMainSession) and renderer consumption are not exercised here; the facts page is obtained by direct Host RPC.",
    };
  } finally {
    await factsSeedHost.stop().catch(() => undefined);
  }

  result.phases.largePayload = {
    read: compactEvent(firstRead),
    domRows: mainIds.length,
    taskRowObservedInMainDom: mainIds.includes(LARGE_TASK_MESSAGE_ID),
    coldLayoutPersisted,
    announceSeedRequestsBeforeFirstRead,
    panelRead: compactEvent(firstPanelRead),
    panelTab: {
      activeTabId: panelTab.activeTabId,
      messageIds: panelTab.messageIds,
      hydrationLoaded: panelTab.hydrationLoaded,
      hydrationMounted: panelTab.hydrationMounted,
      empty: panelTab.empty,
      failed: panelTab.failed,
    },
    legacyColdRead: compactEvent(coldLegacy.event),
    legacyWarmRead: compactEvent(warmLegacy.event),
    candidateWarmRead: compactEvent(warmCandidate.event),
    delegationControlRead: compactEvent(delegationControl.event),
    delegationFullControlRead: compactEvent(delegationFullControl.event),
    bulkComparison,
    childFactsContract: factsEvidence,
  };
  result.evidence.largePayload = {
    projected: LARGE_PROJECTED_EXPECTED,
    legacyBaseline: LARGE_BASELINE_EXPECTED,
    mainPageSize: MAIN_PAGE_SIZE,
    subagentPageSize: SUBAGENT_PAGE,
    observed: {
      mode: "facts-candidate (both flags, facts exclusive)",
      mainDisplayProjection: firstRead.summary.mainDisplayProjection,
      returnedRows: firstRead.summary.returnedRows,
      childRows: firstRead.summary.childRows,
      topLevelRows: firstRead.summary.returnedRows - firstRead.summary.childRows,
      physicalRows: LARGE_PHYSICAL_ROWS,
      omittedChildRows: LARGE_CHILD_ROWS - firstRead.summary.childRows,
      factsRows: firstRead.summary.factsRows,
    },
    transcriptBytes: result.evidence.transcriptBefore.bytes,
    seedFullReadSkipped: true,
    coldLayoutPersisted,
    clickToVisibleMs,
    sessionGet,
    panel: {
      clickToPanelVisibleMs,
      returnedRows: firstPanelRead.summary.returnedRows,
      childRows: firstPanelRead.summary.childRows,
      note: "panel bytes/RTT are intentionally not recorded; main-page bytes/RTT only",
    },
    bulkComparison,
    childFactsContract: factsEvidence,
  };
}
let mainTryEntered = false;
try {
  mainTryEntered = true;
  // ------------------------------------------------------------------ seed
  lifecycle.assertCanLaunch("seed host");
  host = new Host(REAL_HOST, dataDir);
  trackedHost = lifecycle.trackHost(host, "seed-host");
  await host.start();
  await host.call("workspace.set", { path: workspace });
  await host.call("settings.set", {
    language: "en",
    defaultMode: "agent",
    defaultPermissionMode: "auto",
    autoGenerateTitle: false,
  });
  const seedSessionId = DELEGATION_RUNS_MODE ? DR_SESSION : LARGE_PAYLOAD ? LARGE_SESSION : SESSION_A;
  const delegationRunsSeed = DELEGATION_RUNS_MODE ? delegationRunsSeedRows() : null;
  const importA = await host.call("session.import", DELEGATION_RUNS_MODE
    ? { session: summary(DR_SESSION, DR_SESSION_TITLE, 0), messages: delegationRunsSeed.importRows }
    : LARGE_PAYLOAD
      ? { session: summary(LARGE_SESSION, "Large payload fixture", 0), messages: largePayloadMessages() }
      : { session: summary(SESSION_A, SESSION_A_TITLE, 0), messages: fixtureMessages() }, 120_000);
  assert.equal(importA.imported, true, DELEGATION_RUNS_MODE ? "delegation-runs fixture imported" : LARGE_PAYLOAD ? "large-payload fixture imported" : "delegate-heavy fixture imported");
  if (DELEGATION_RUNS_MODE) {
    // `session.import` alone is legacy/absent for delegation runs: it
    // creates no tracked run records, so the host can never echo
    // `delegationRuns:true` for an import-only session. Seed the rest
    // through the production append path, in producer order: running
    // Task -> children -> same-id settlement refresh -> parent tail.
    // Keep-last dedupe keeps one logical Task row, so the physical
    // counts asserted below (`DR_PHYSICAL_ROWS`) are unchanged.
    for (const row of delegationRunsSeed.appendRows) {
      await host.call("session.appendMessage", { sessionId: DR_SESSION, message: row });
    }
  }
  if (!LARGE_PAYLOAD && !DELEGATION_RUNS_MODE) {
    const importB = await host.call("session.import", {
      session: summary(SESSION_B, SESSION_B_TITLE, 10),
      messages: [
        message("b-user", "user", "An ordinary question."),
        message("b-assistant", "assistant", "An ordinary answer."),
        message("b-user-2", "user", "Another ordinary question."),
      ],
    });
    assert.equal(importB.imported, true, "ordinary fixture imported");
  }
  // The large-payload and delegation-runs branches must not pay a full
  // session.get here: the first read persists the on-disk layout, so
  // reading at seed time would warm the very open being measured
  // (large-payload) or the measured first open (delegation-runs).
  const fullBefore = LARGE_PAYLOAD || DELEGATION_RUNS_MODE ? null : await host.call("session.get", { id: SESSION_A });
  if (!LARGE_PAYLOAD && !DELEGATION_RUNS_MODE) assert.equal(fullBefore.session.messageCount, TOP_LEVEL_TOTAL + CHAIN_CHILD_TOTAL);
  result.evidence.seeded = DELEGATION_RUNS_MODE
    ? {
        physicalMessageCount: DR_PHYSICAL_ROWS,
        topLevelRows: DR_PHYSICAL_ROWS - DR_CHILD_IDS.length,
        childRows: DR_CHILD_IDS.length,
        seedFullReadSkipped: true,
        seedMethod: "import-shell+appendMessage",
      }
    : LARGE_PAYLOAD
    ? {
        physicalMessageCount: LARGE_PHYSICAL_ROWS,
        topLevelRows: LARGE_TOP_LEVEL_ROWS,
        childRows: LARGE_CHILD_ROWS,
        seedFullReadSkipped: true,
      }
    : {
        physicalMessageCount: fullBefore.session.messageCount,
        physicalRows: fullBefore.session.messages.length,
        topLevelRows: fullBefore.session.messages.filter((row) => !row.parentToolCallId).length,
        childRows: fullBefore.session.messages.filter((row) => row.parentToolCallId).length,
        chainChildRows: CHAIN_CHILD_TOTAL,
        topLevelBudgetRows: TOP_LEVEL_TOTAL,
        ordinaryRows: ORDINARY_ROWS,
      };
  const transcriptPath = join(dataDir, "sessions", `${seedSessionId}.jsonl`);
  assert(existsSync(transcriptPath), "seeded transcript file found");
  if (LARGE_PAYLOAD) {
    assert(!existsSync(`${transcriptPath}.layout`), "no persisted layout before the measured large-payload open");
  }
  const sidecarPath = join(dataDir, "sessions", `${SESSION_A}.snapshots.jsonl`);
  const transcriptBefore = readFileSync(transcriptPath);
  result.evidence.transcriptBefore = {
    path: relative(tempRoot, transcriptPath),
    bytes: transcriptBefore.length,
    sha256: sha256(transcriptBefore),
  };
  await trackedHost.stop();
  trackedHost = null;
  host = null;

  const fullBeforeMessages = fullBefore?.session.messages ?? [];

  // ---------------------------------------------------------- first desktop
  await launchDesktop();
  result.evidence.consoleErrorsFirstBoot = desktop.consoleErrors.slice();
  const aRow = `[data-sidebar-session-row="${DELEGATION_RUNS_MODE ? DR_SESSION : LARGE_PAYLOAD ? LARGE_SESSION : SESSION_A}"]`;
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector(${JSON.stringify(aRow)}))`),
    "delegate-heavy sidebar row",
    60_000,
  );

  // ------------------------------------------------- 1. sidebar -> main scope
  const mainFrom = mark();
  const perfMainClickedAtMs = PERF_PROFILE ? Date.now() : null;
  await desktop.evaluate(
    `document.querySelector(${JSON.stringify(aRow)}).click()`,
  );
  if (DELEGATION_RUNS_MODE) {
    await runDelegationRunsOpen({ mainFrom, clickedAtMs: perfMainClickedAtMs });
  }
  if (LARGE_PAYLOAD) {
    await runLargePayloadOpen({ mainFrom, clickedAtMs: perfMainClickedAtMs });
  }
  // Default 19-phase journey. Skipped in large-payload and
  // delegation-runs modes, which fall through to the shared
  // evidence/finalization after this block. The block keeps its
  // historical indentation to keep this diff reviewable.
  let finalHydrationBatches = null;
  if (!LARGE_PAYLOAD && !DELEGATION_RUNS_MODE) {
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "delegate-heavy transcript opens",
    60_000,
  );
  const initialMainRead = await until(
    () => readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main")[0],
    "the opening main-scoped read",
  );
  assert.equal(initialMainRead.params.historyScope.kind, "main");
  assert.equal(initialMainRead.params.projectChildPayloads, true, "live opening read sends projectChildPayloads:true");
  assert.equal(initialMainRead.params.projectChildFacts, true, "live opening read sends projectChildFacts:true (renderer sends both flags)");
  assert.equal(initialMainRead.params.messageLimit, MAIN_PAGE_SIZE);
  assert.equal(initialMainRead.params.contentLimit, 64 * 1024);
  assert.equal(initialMainRead.params.messageBefore, undefined);
  // Facts projection, as on the large-payload opening path: the renderer
  // sends both flags and the Host contract is facts-first/exclusive, so
  // the bounded-latest page omits its eligible span children and folds
  // their facts onto the retained Task rows. Derived from the fixture
  // layout above, the tail page's 100 counted rows span physical
  // [2143, 2251) with eight resume-run children inside that span; the
  // oracle below is the independent `expectedChildRunFacts` fold over a
  // non-mutating slice of the preexisting `fullBeforeMessages` covering
  // exactly that span (`slice` copies the array and the oracle does not
  // mutate its rows, so the full-before rows stay intact for later
  // phases). The flag-absent 108-row legacy page remains the separate
  // golden the large-payload controls assert — it is not the live
  // opening expectation here. Cursors and the physical `messageCount`
  // are the legacy page's.
  const openingPageFullRows = fullBeforeMessages.slice(MAIN_TAIL_PAGE_START, MAIN_TAIL_PAGE_END);
  assert.equal(openingPageFullRows.length, MAIN_TAIL_PAGE_END - MAIN_TAIL_PAGE_START, "the preexisting full-before slice covers the tail page's whole physical span");
  const openingFactsOracle = expectedChildRunFacts(openingPageFullRows);
  assert.deepEqual(openingFactsOracle.omittedIds, MAIN_TAIL_PAGE_CHILD_IDS, "oracle omits exactly the eight resume-run children inside the tail span");
  const expectedOpeningFactsByTaskId = {};
  for (const [taskId, callId] of Object.entries(openingFactsOracle.taskCallById)) {
    if (openingFactsOracle.factsByCallId[callId]) expectedOpeningFactsByTaskId[taskId] = openingFactsOracle.factsByCallId[callId];
  }
  assert.deepEqual(Object.keys(expectedOpeningFactsByTaskId), [TASK_2, TASK_3], "oracle folds facts only onto the two retained resume Task rows");
  assert.equal(initialMainRead.summary.mainDisplayProjection, "childRunFacts", "live opening read applies the facts projection (both flags: facts win exclusively)");
  assert.equal(initialMainRead.summary.returnedRows, MAIN_PAGE_SIZE, "opening facts page retains exactly its 100 counted top-level rows");
  assert.equal(initialMainRead.summary.returnedRows, openingFactsOracle.retainedIds.length, "opening facts page retains exactly the oracle retained rows");
  assert.equal(initialMainRead.summary.childRows, 0, "opening facts page retains no child rows");
  assert.equal(initialMainRead.summary.returnedRows - initialMainRead.summary.childRows, MAIN_PAGE_SIZE, "opening page counts exactly the bounded top-level rows");
  assert.equal(initialMainRead.summary.messageCount, TOP_LEVEL_TOTAL + CHAIN_CHILD_TOTAL, "opening facts page keeps the physical messageCount (omitted children still counted)");
  assert.equal(initialMainRead.summary.messageStart, MAIN_TAIL_PAGE_START, "opening page starts at its first counted row's physical index");
  assert.equal(initialMainRead.summary.messageEnd, MAIN_TAIL_PAGE_END, "opening page ends at the physical transcript end");
  assert.equal(initialMainRead.summary.hasMoreBefore, true, "older top-level history remains");
  assert.equal(initialMainRead.summary.hasMoreAfter, false, "the opening page is the transcript tail");
  assert.equal(initialMainRead.summary.projectedChildRows, 0, "facts projection carries no payload markers (precedence is exclusive, not layered)");
  assert.deepEqual(
    initialMainRead.summary.messageIds.filter((id) => id.startsWith("child-")),
    [],
    "no span child survives on the opening facts page",
  );
  assert.deepEqual(initialMainRead.summary.messageIds, openingFactsOracle.retainedIds, "opening page's retained rows keep physical identity and order, with the eight omitted children absent");
  assert.deepEqual(initialMainRead.summary.factsTaskIds, [TASK_2, TASK_3], "facts ride only on the two retained resume Task rows");
  // Cross-page chain title: the root Task row is off this page, so each
  // retained resume must carry the root's description as `chainDescription`
  // (not its own), and no other row on the page may carry the fact.
  assert.deepEqual(initialMainRead.summary.chainDescriptionTaskIds, [TASK_2, TASK_3], "chainDescription rides only on the two retained resume Task rows");
  assert.deepEqual(
    initialMainRead.summary.chainDescriptionsByTaskId,
    { [TASK_2]: ROOT_TITLE, [TASK_3]: ROOT_TITLE },
    "both retained resumes name the off-page chain root, never their own descriptions",
  );
  assert.equal(initialMainRead.summary.factsRows, 2, "exactly the two resume Task rows carry folded facts");
  assert.deepEqual(initialMainRead.summary.factsByTaskId, expectedOpeningFactsByTaskId, "actual childRunFacts equal the independent oracle fold");
  for (const taskId of [TASK_2, TASK_3]) {
    const actualFacts = initialMainRead.summary.factsByTaskId?.[taskId];
    assert(actualFacts, `opening facts page carries facts on ${taskId}`);
    assert.equal(actualFacts.firstAgentName, "explorer", `${taskId}: first omitted child's agent name is folded`);
    assert.equal(actualFacts.hasRunFacts, true, `${taskId}: omitted children contribute run facts`);
    assert.equal(actualFacts.hasAnswer, true, `${taskId}: omitted assistant children contribute an answer`);
    assert.equal(actualFacts.latestUsage, undefined, `${taskId}: fixture children carry no usage, so no latestUsage is folded`);
  }
  assert.equal(
    initialMainRead.summary.messageIdsCompacted,
    false,
    "the opening page's full identity list is recorded, not compacted",
  );
  const mainIds = await mainRowIds();
  assert(!mainIds.some((id) => /^child-[123]-/.test(id)), "no delegate child renders standalone");
  assert(mainIds.includes(TASK_3), "the newest root Task card is in the main page");
  assert(!mainIds.includes(TASK_1), "the root Task card is outside the newest page budget");
  if (PERF_PROFILE) {
    performanceProfile.initialMain = {
      clickToDisplayMs: Date.now() - perfMainClickedAtMs,
      sessionGet: perfSessionGet(initialMainRead),
    };
    perfSampleProcesses("afterInitialMainDisplay");
  }
  result.phases.sidebarMain = {
    read: compactEvent(initialMainRead),
    domRows: mainIds.length,
    domHasChildRows: mainIds.filter((id) => /^child-/.test(id)),
  };
  await desktop.screenshot("01-main-scoped-open.png");

  // ------------------------------------------------------ 2. main paging
  // The mounted window grows before the view pages, so reach the head by
  // repeating the scroll-to-top event until both the older read and the
  // oldest root Task card are present.
  const pageMainFrom = mark();
  const olderMainRead = await driveMainScroll({ fromSeq: pageMainFrom, untilTasks: [TASK_1] });
  assert(olderMainRead, "paging fetches an older main page");
  assert.equal(
    olderMainRead.params.messageBefore,
    initialMainRead.summary.messageStart,
    "older main read uses the first page's physical cursor",
  );
  assert.equal(olderMainRead.params.messageLimit, MAIN_PAGE_SIZE);
  assert.equal(olderMainRead.params.contentLimit, 64 * 1024);
  // The older page is cursor-paged (`messageBefore`), which is outside
  // the facts projection's eligibility, so it stays unprojected: it
  // counts the remaining top-level rows and returns every child in
  // their physical span [0, tail start): the root run's children.
  assert.equal(olderMainRead.summary.mainDisplayProjection, null, "older cursor-paged page stays unprojected (no facts discriminant)");
  assert.equal(olderMainRead.summary.factsRows, 0, "older cursor-paged page carries no facts on any row");
  assert.deepEqual(olderMainRead.summary.chainDescriptionTaskIds, [], "older cursor-paged (non-latest) page carries no chainDescription on any row");
  assert.equal(olderMainRead.summary.returnedRows, MAIN_OLDER_PAGE_RETURNED_ROWS, "older page returns every physical row before the tail page");
  assert.equal(olderMainRead.summary.childRows, MAIN_OLDER_PAGE_CHILD_ROWS, "older page's span children are exactly the root run's children");
  assert.equal(olderMainRead.summary.childRows, FIRST_RUN_CHILDREN, "older page carries the whole first run");
  assert.equal(olderMainRead.summary.returnedRows - olderMainRead.summary.childRows, MAIN_OLDER_PAGE_TOP_COUNT, "older page counts exactly the remaining top-level rows");
  assert.equal(olderMainRead.summary.hasMoreBefore, false, "main paging ends at the transcript head");
  assert.equal(olderMainRead.summary.hasMoreAfter, true, "the tail page follows the older page");
  assert.equal(olderMainRead.summary.messageStart, 0, "the older page reaches the physical head");
  assert.equal(olderMainRead.summary.messageEnd, MAIN_TAIL_PAGE_START, "the older page ends where the tail page begins, with no row repeated or skipped");
  assert.equal(olderMainRead.summary.messageIds[0], "root-user", "the older page opens on the fixture's first row");
  assert.equal(olderMainRead.summary.messageIds.at(-1), "ordinary-47", "the older page ends on the last counted row before the tail page");
  assert.equal(olderMainRead.summary.messageIdsCompacted, true, "the older page's identity list is compacted at this size, so its edges are the recorded proof");
  const pagedMainIds = await mainRowIds();
  assert(!pagedMainIds.some((id) => /^child-[123]-/.test(id)), "older page does not leak children");
  assert(pagedMainIds.includes(TASK_1), "the oldest root Task card is mounted after paging");
  const mainReadsAfterPaging = readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main");
  assert.equal(mainReadsAfterPaging.length, 2, "paging costs exactly one older main read");
  result.phases.mainPaging = {
    olderRead: compactEvent(olderMainRead),
    mainReads: mainReadsAfterPaging.map((event) => event.params),
    domRows: pagedMainIds.length,
  };

  // --------------------------------------------- 3. root Task opens panel
  const panelFrom = mark();
  const perfPanelClickedAtMs = PERF_PROFILE ? Date.now() : null;
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the delegation tab",
    30_000,
  );
  const firstPanelRead = await until(
    () =>
      readsFor(panelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the panel's first delegation-scoped read",
  );
  assert.equal(firstPanelRead.params.historyScope.id, DELEGATION);
  assert.equal(firstPanelRead.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(firstPanelRead.params.contentLimit, 64 * 1024);
  assert.equal(firstPanelRead.params.messageBefore, undefined);
  assert.equal(firstPanelRead.params.messageAround, undefined);
  assert.equal(firstPanelRead.summary.historyScope.id, DELEGATION, "canonical chain identity echoes");
  assert.deepEqual(
    firstPanelRead.summary.historyContextIds,
    [TASK_1, TASK_2, TASK_3],
    "the whole resume-connected Task chain answers as context",
  );
  assert.deepEqual(
    firstPanelRead.summary.historyRuns.map((run) => ({
      callId: run.callId,
      taskMessageId: run.taskMessageId,
      taskIndex: run.taskIndex,
      firstChildIndex: run.firstChildIndex,
    })),
    [
      { callId: CALL_1, taskMessageId: TASK_1, taskIndex: CALL_1_TASK_INDEX, firstChildIndex: CALL_1_FIRST_CHILD },
      { callId: CALL_2, taskMessageId: TASK_2, taskIndex: CALL_2_TASK_INDEX, firstChildIndex: CALL_2_FIRST_CHILD },
      { callId: CALL_3, taskMessageId: TASK_3, taskIndex: CALL_3_TASK_INDEX, firstChildIndex: CALL_3_FIRST_CHILD },
    ],
    "the host states each run's physical Task row and first selected child",
  );
  assert(firstPanelRead.summary.childRows === firstPanelRead.summary.returnedRows);
  assert.equal(firstPanelRead.summary.returnedRows, SUBAGENT_PAGE);
  assert.equal(firstPanelRead.summary.hasMoreBefore, true);
  assert.equal(firstPanelRead.summary.mainDisplayProjection, null, "delegation reads never apply the main facts projection");
  assert.equal(firstPanelRead.summary.factsRows, 0, "delegation page carries no folded facts (full child rows instead)");
  // Full child retrieval for the rows the opening facts page omitted:
  // delegation-scoped reads are unprojected, and the panel's first tail
  // page ends with exactly those eight children, in physical order (the
  // compacted identity list's recorded tail is the proof — no extra read).
  assert.deepEqual(
    firstPanelRead.summary.messageIds.slice(-MAIN_TAIL_PAGE_CHILD_IDS.length),
    MAIN_TAIL_PAGE_CHILD_IDS,
    "all eight children omitted from the opening facts page are retrieved at the tail of the panel's first delegation page",
  );
  await awaitHydration("the panel's first page");
  const firstTab = await tabState();
  assert.equal(firstTab.activeTabId, `subagent:${DELEGATION}`);
  assert(firstTab.rowIds.includes(`child-1-${FIRST_RUN_CHILDREN - 1}`), "latest delegate page renders");
  assert(firstTab.rowIds.includes("child-3-c"), "the third chain segment renders");
  assert(firstTab.empty === false && firstTab.failed === false);
  assert(firstTab.status.length > 0, "the panel renders the chain status label");
  // The tail page is cut inside the root run. The loaded interval keeps all
  // 500 children plus the three run prompts (503 units); the DOM mounts only
  // the bounded slice at the tail, with the root run's prompt standing
  // separately above that slice at its real position and the two resume
  // prompts inside the slice at their own rows. Each prompt draws once.
  assert.equal(firstTab.hydrationLoaded, SUBAGENT_PAGE + 3, "the tail page loads 500 children plus three run prompts");
  assert(
    firstTab.hydrationMounted > 0 && firstTab.hydrationMounted <= SUBAGENT_MOUNTED_BOUND,
    `the tail page mounts a bounded slice (${firstTab.hydrationMounted} of ${firstTab.hydrationLoaded} loaded)`,
  );
  assert.equal(firstTab.rowIds.at(-1), "child-3-c", "the mounted slice ends at the chain tail it opened on");
  assert.deepEqual(
    firstTab.taskBriefIds,
    [TASK_1, TASK_2, TASK_3],
    "every run with a loaded child draws its prompt exactly once",
  );
  assert.deepEqual(
    firstTab.userPromptIds,
    [TASK_1, TASK_2, TASK_3],
    "the drawn user rows are those runs' own Task rows",
  );
  assert.equal(firstTab.messageIds[0], TASK_1, "the root prompt stands separately above the slice cut inside its run");
  assertBriefDomStability(firstTab, "the initial scoped panel");
  assert.equal(firstTab.loading.present, true, "older-loading furniture is mounted before it is needed");
  assert.equal(firstTab.loading.ariaHidden, "true", "idle older-loading furniture is hidden");
  assert(!firstTab.messageIds.includes("root-user"), "the ordinary root prompt stays outside the local scope");
  assert(!firstTab.messageIds.includes("ordinary-0"), "ordinary main rows stay outside the local scope");
  if (PERF_PROFILE) {
    performanceProfile.firstDelegationPage = {
      clickToDisplayMs: Date.now() - perfPanelClickedAtMs,
      sessionGet: perfSessionGet(firstPanelRead),
    };
    perfSampleProcesses("afterFirstDelegationPage");
    const statusStartedAtMs = Date.now();
    const statusResult = await desktop.evaluate(
      `window.piDesktop.invoke(window.piDesktop.channels.invoke.agentGetStatus, ${JSON.stringify(SESSION_A)})`,
    );
    performanceProfile.agentGetStatus = {
      elapsedMs: Date.now() - statusStartedAtMs,
      isRunning: statusResult?.data?.status?.isRunning ?? null,
      pendingToolConfirmations: statusResult?.data?.status?.pendingToolConfirmations ?? null,
    };
  }
  result.phases.panelOpen = { read: compactEvent(firstPanelRead), tab: firstTab };

  // ----------------- 3b. search a nested child -> its owning tab, from a partial window
  // The panel opened on the scope's tail page, so the early nested child is
  // outside the window: the focus read must replace it with the target's page.
  const searchFrom = mark();
  await desktop.evaluate(
    `(() => {
      const button = document.querySelector('button[aria-label="Search"]');
      if (!button) throw new Error('search control missing');
      button.click();
    })()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.search-input'))`),
    "search dialog",
  );
  await desktop.evaluate(
    `(() => {
      const input = document.querySelector('.search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(NESTED_TOKEN)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await until(
    () =>
      desktop.evaluate(
        `Array.from(document.querySelectorAll('.search-message-hit')).some((hit) => hit.textContent.includes(${JSON.stringify(NESTED_TOKEN)}))`,
      ),
    "the nested child search hit",
    30_000,
  );
  await desktop.evaluate(
    `Array.from(document.querySelectorAll('.search-message-hit')).find((hit) => hit.textContent.includes(${JSON.stringify(NESTED_TOKEN)})).click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.search-dialog')`),
    "search dialog closes",
  );
  const physicalSearchRead = await until(
    () =>
      readsFor(
        searchFrom,
        (event) =>
          event.params.messageAround === NESTED_TARGET &&
          event.params.historyScope === undefined,
      )[0],
    "the physical search read",
  );
  assert.equal(physicalSearchRead.params.messageLimit, 60);
  assert.equal(physicalSearchRead.params.contentLimit, 64 * 1024);
  assert.equal(physicalSearchRead.summary.navigationParentId, TASK_1, "physical search resolves the owning Task");
  // The search request is made under the parent tool-call id, while the tab it
  // lands in already holds the delegation identity. The focus has to reach the
  // mounted surface, so the target row must be rendered and marked there.
  const searchFocusDeadline = Date.now() + 8_000;
  let focused = { present: false };
  while (Date.now() < searchFocusDeadline) {
    focused = await desktop.evaluate(
      `(() => {
        const list = document.querySelector('.subagent-transcript-list');
        const row = list ? list.querySelector('[data-message-id="${NESTED_TARGET}"]') : null;
        const scroller = document.querySelector('.subagent-transcript-scroll');
        // A literal-text hit paints through the CSS Highlight registry; the
        // source class only marks source-only owners (link destinations, markup).
        const highlight = globalThis.CSS?.highlights?.get('transcript-search');
        let ranges = 0;
        let anchored = false;
        if (highlight) {
          for (const range of highlight) {
            ranges += 1;
            if (range.startContainer.parentElement?.closest('[data-message-id]') === row) anchored = true;
          }
        }
        const viewport = scroller ? scroller.getBoundingClientRect() : { top: 0, height: 0 };
        const box = row ? row.getBoundingClientRect() : { top: 0 };
        return row ? {
          present: true,
          highlighted: row.classList.contains('transcript-search-source-match') || anchored,
          highlightRanges: ranges,
          topGap: box.top - viewport.top,
          viewportHeight: viewport.height,
          activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
        } : {
          present: false,
          activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
          panelRows: list ? list.querySelectorAll('[data-message-id]').length : 0,
        };
      })()`,
    );
    if (focused.present) break;
    await delay(200);
  }
  const scopedFocusRead = readsFor(
    searchFrom,
    (event) =>
      event.summary?.historyScope?.kind === "delegation" &&
      event.params.messageAround === NESTED_TARGET,
  )[0];
  assert(scopedFocusRead, "the focused search spent a delegation-scoped read");
  assert.equal(
    scopedFocusRead.params.historyScope.id,
    DELEGATION,
    "the focus read follows the tab the open request landed in, not the identity that asked",
  );
  assert.equal(scopedFocusRead.summary.historyScope.id, DELEGATION, "the scope answer echoes the tab chain");
  assert.equal(focused.present, true, `the focused target is missing from the open panel: ${JSON.stringify(focused)}`);
  assert.equal(focused.highlighted, true, `the focused target carries the search highlight: ${JSON.stringify(focused)}`);
  assert.ok(
    focused.topGap >= 0 && focused.topGap <= Math.max(120, focused.viewportHeight * 0.5),
    `the focused target is scrolled into the panel viewport: ${JSON.stringify(focused)}`,
  );
  assert.equal(focused.activeTabId, `subagent:${DELEGATION}`, "the focus lands in the chain's own tab");
  const _focusView = () =>
    desktop.evaluate(
      `(() => {
        const list = document.querySelector('.subagent-transcript-list');
        const ids = list
          ? Array.from(list.querySelectorAll('.message-row.assistant[data-message-id]')).map((row) => row.getAttribute('data-message-id'))
          : [];
        const scroller = document.querySelector('.subagent-transcript-scroll');
        return {
          rows: ids.length,
          uniqueRows: new Set(ids).size,
          firstRow: ids[0] ?? null,
          lastRow: ids[ids.length - 1] ?? null,
          focusVisible: ids.includes(${JSON.stringify(NESTED_TARGET)}),
          omittedMarker: Boolean(document.querySelector('[data-testid="subagent-history-omitted"]')),
          jump: Boolean(document.querySelector('.subagent-transcript-jump')),
          distanceFromBottom: scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : null,
        };
      })()`,
    );
  await awaitHydration("the focused window");
  const focusedPage = await _focusView();
  const focusedTab = await tabState();
  // The focused page holds run-one children only, so exactly one run prompt
  // (TASK_1) stands with it: drawn once, separately above the mounted slice
  // cut inside that run, while the loaded interval keeps the whole page.
  assert.deepEqual(focusedTab.userPromptIds, [TASK_1], "the focused window draws its run's Task prompt exactly once");
  assert.deepEqual(focusedTab.taskBriefIds, [TASK_1], "the focused window draws its run's Task brief exactly once");
  assert.equal(focusedTab.messageIds[0], TASK_1, "the run prompt stands separately above the slice cut inside its run");
  assert.equal(
    focusedTab.hydrationLoaded,
    scopedFocusRead.summary.returnedRows + 1,
    "the focused page loads every read row plus its one run prompt",
  );
  const mainSearchIds = await mainRowIds();
  assert(!mainSearchIds.includes(NESTED_TARGET), "the main transcript still holds no child row");
  // The focused read replaced the tail window with the one page it selected.
  // The loaded interval is that whole page; the DOM mounts a bounded slice
  // of it around the target, never the distant tail beside it.
  assert(
    focusedPage.rows > 0 && focusedPage.rows <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
    `the focused window mounts a bounded slice of its page (${focusedPage.rows} of ${focusedTab.hydrationLoaded} loaded)`,
  );
  assert.equal(focusedPage.uniqueRows, focusedPage.rows, "the focused page repeats no row");
  assert.equal(focusedPage.focusVisible, true, "the target sits inside the focused window");
  assert(
    focusedPage.lastRow !== "child-3-c",
    "the distant tail is not kept as an island beside the target",
  );
  const focusedFirstOrdinal = Number((/^child-1-(\d+)$/.exec(focusedPage.firstRow ?? "") ?? [])[1]);
  const focusedLastOrdinal = Number((/^child-1-(\d+)$/.exec(focusedPage.lastRow ?? "") ?? [])[1]);
  assert(
    Number.isInteger(focusedFirstOrdinal) &&
      Number.isInteger(focusedLastOrdinal) &&
      focusedLastOrdinal - focusedFirstOrdinal + 1 === focusedPage.rows,
    `the focused slice is one contiguous run-one interval (${focusedPage.firstRow}..${focusedPage.lastRow}, ${focusedPage.rows} rows)`,
  );
  assert.equal(focusedTab.rowIds.includes(NESTED_TARGET), true, "the focused slice carries the target row");
  assert.equal(new Set(focusedTab.rowIds).size, focusedTab.rowIds.length, "the focused slice repeats no row");
  assert.equal(focusedPage.omittedMarker, false, "no omission marker stands in for the distance");
  assert.equal(focusedPage.jump, true, "a historical focused window offers the jump control");
  result.phases.searchNested = {
    physicalRead: compactEvent(physicalSearchRead),
    scopedFocusRead: compactEvent(scopedFocusRead),
    focused,
    page: focusedPage,
    mainRows: mainSearchIds.length,
  };
  await desktop.screenshot("03-search-nested-focused.png");

  // ---------------- 3b. a reader reach at the exact loaded bottom continues
  // The focused window is historical: newer rows exist beyond its end, so its
  // bottom is where the next page begins - not the chain's newest row. A real
  // wheel that carries the pane onto its loaded bottom — the clamp at
  // `scrollHeight - clientHeight`, proven by the shared criterion in
  // `scoped-history-loaded-bottom.mjs` — is a reader reach there, so the
  // window continues forward from its own end instead of re-pinning a
  // viewport that is nowhere near the tail.
  const forwardFrom = mark();
  // The held request is the wire fact to read: the gate withholds the answer,
  // so no response exists yet when the reach has to be measured.
  const forwardRequests = () =>
    hostRequests(forwardFrom).filter(
      (event) =>
        event.method === "session.get" &&
        event.params?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const forwardReads = () =>
    readsFor(
      forwardFrom,
      (event) =>
        event.summary?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const forwardPointer = () =>
    desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        if (!scroller) return null;
        const rect = scroller.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + Math.min(rect.height / 2, 240),
          geometry: {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            distanceFromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
            devicePixelRatio: window.devicePixelRatio ?? null,
          },
          jump: Boolean(document.querySelector('.subagent-transcript-jump')),
        };
      })()`,
    );
  // Two post-wheel samples taken on successive animation frames, so the
  // shared loaded-bottom criterion can require cross-frame stability
  // instead of trusting one reading. A frame that never fires (hidden
  // window) resolves after a timeout as not frame-separated — recorded
  // in the verdict, never silently treated as a frame.
  const forwardPointerAcrossFrames = () =>
    desktop.evaluate(
      `(async () => {
        const frame = () => new Promise((resolve) => {
          let settled = false;
          requestAnimationFrame(() => { if (!settled) { settled = true; resolve(true); } });
          setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, 2000);
        });
        const sample = () => {
          const scroller = document.querySelector('.subagent-transcript-scroll');
          if (!scroller) return null;
          const rect = scroller.getBoundingClientRect();
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + Math.min(rect.height / 2, 240),
            geometry: {
              scrollTop: scroller.scrollTop,
              scrollHeight: scroller.scrollHeight,
              clientHeight: scroller.clientHeight,
              distanceFromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
              devicePixelRatio: window.devicePixelRatio ?? null,
            },
            jump: Boolean(document.querySelector('.subagent-transcript-jump')),
          };
        };
        const firstFrame = await frame();
        const first = sample();
        const secondFrame = await frame();
        const second = sample();
        return { first, second, frameSeparated: firstFrame && secondFrame };
      })()`,
    );
  const focusedEnd = scopedFocusRead.summary.messageEnd;
  const forwardReady = await tabState();
  assert.equal(
    forwardReady.hydrationState,
    "ready",
    "the forward reach is made once every loaded row is laid out",
  );
  const forwardLoadedBefore = forwardReady.hydrationLoaded;
  assert.equal(
    forwardLoadedBefore,
    scopedFocusRead.summary.returnedRows + 1,
    "the forward reach starts from the focused page's whole loaded interval plus its run prompt",
  );
  // The commit probe already sampled everything before this reach; the slice
  // from here belongs to the appended page alone.
  const forwardProbeFrom = await desktop.evaluate(
    "globalThis.__scopedHydrationCommits ? globalThis.__scopedHydrationCommits.length : 0",
  );
  // Hold the host answer after the request reaches the proxy, so the reach is
  // measured at the exact end before the appended page can grow the pane.
  writeFileSync(proxy.gatePath, "hold forward delegation read\n");
  let forwardReach = null;
  let forwardRequest = null;
  let forwardAnchorAtReach = null;
  let forwardBottomVerdict = null;
  try {
    let view = await forwardPointer();
    assert(view, "the delegate pane is open for the forward reach");
    await desktop.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: view.x, y: view.y, pointerType: "mouse",
    });
    for (let attempt = 0; attempt < 40 && !forwardRequest; attempt += 1) {
      await desktop.send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: view.x, y: view.y,
        deltaX: 0, deltaY: 2_000, pointerType: "mouse",
      });
      await delay(30);
      view = await forwardPointer();
      forwardRequest = forwardRequests()[0] ?? null;
    }
    // The read fires as soon as the reach is spent; the mounted slice itself
    // still has to travel to the loaded end behind it, and the measured
    // scroll range settles only once that travel lands. Keep wheeling onto
    // the end (the answer is still held) until the shared loaded-bottom
    // criterion proves the pane is clamped there: a sample inside the 1px
    // product rounding bound is only a candidate, and one real extra wheel
    // plus frame-separated samples must then show no advancement, unchanged
    // heights, and ready hydration. A fractional-DPR remainder (0.5px) is
    // therefore accepted on that proof, never by widening the bound, and a
    // still-movable, layout-less, or >1px sample keeps the loop honest
    // until the attempt budget spends the verdict the assertions judge.
    for (let attempt = 0; attempt < 40 && forwardRequest && !forwardBottomVerdict?.atBottom; attempt += 1) {
      const beforeView = await forwardPointer();
      if (!beforeView) break;
      if (!isLoadedBottomCandidate(beforeView.geometry)) {
        await desktop.send("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: beforeView.x, y: beforeView.y,
          deltaX: 0, deltaY: 2_000, pointerType: "mouse",
        });
        await delay(30);
        continue;
      }
      // Candidate within the rounding bound: spend one real extra wheel
      // and judge the clamp on the frame-separated samples behind it.
      await desktop.send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: beforeView.x, y: beforeView.y,
        deltaX: 0, deltaY: 2_000, pointerType: "mouse",
      });
      const frames = await forwardPointerAcrossFrames();
      forwardBottomVerdict = evaluateLoadedBottomClamp({
        beforeWheel: beforeView.geometry,
        afterWheel: frames.first?.geometry ?? null,
        settled: frames.second?.geometry ?? null,
        crossFrameStable: frames.frameSeparated === true,
        hydrationState: (await tabState()).hydrationState,
      });
      forwardReach = frames.second ?? frames.first ?? beforeView;
      if (!forwardBottomVerdict.atBottom) await delay(30);
    }
    if (!forwardBottomVerdict) {
      // No candidate probe ever ran (no request, no pane, or never within
      // the bound): judge the final sample by the same criterion so the
      // failure below carries its geometry and DPR instead of a bare
      // missing-reach error.
      forwardReach = await forwardPointer();
      forwardBottomVerdict = evaluateLoadedBottomClamp({
        beforeWheel: forwardReach?.geometry ?? null,
        afterWheel: null,
        settled: null,
        crossFrameStable: false,
        hydrationState: (await tabState()).hydrationState,
      });
    }
    forwardAnchorAtReach = (await tabState()).anchor;
    if (forwardAnchorAtReach) {
      await desktop.evaluate(
        `globalThis.__scopedProbeAnchorId = ${JSON.stringify(forwardAnchorAtReach.id)}`,
      );
    }
  } finally {
    rmSync(proxy.gatePath, { force: true });
  }
  // Record the probe evidence before any assertion can throw, so the
  // result — and, on failure, the failure JSON the outer catch writes —
  // carries the verdict's samples (geometry and DPR) and rejection
  // reasons, not just a bare mismatch.
  result.phases.searchForwardBottomProbe = {
    ...forwardBottomVerdict,
    reach: forwardReach?.geometry ?? null,
    jump: forwardReach?.jump ?? null,
  };
  assert(
    forwardBottomVerdict?.atBottom,
    `the reach is proven at the clamped loaded bottom (verdict ${JSON.stringify(forwardBottomVerdict)}; reach ${JSON.stringify(forwardReach)})`,
  );
  assert(
    forwardRequest,
    `the exact loaded bottom spends a forward read (${JSON.stringify(forwardReach)})`,
  );
  const forwardAnswer = await until(
    () => hostEvents(forwardFrom, "response").find((event) => event.seq === forwardRequest.seq),
    "the held forward answer",
    20_000,
  );
  const forwardSummary = forwardAnswer.summary;
  assert.equal(
    forwardReach.jump,
    true,
    "the tail control stays available at the exact end before any latest read",
  );
  assert.equal(forwardRequest.params.historyScope.id, DELEGATION, "the forward read stays inside the chain");
  assert.equal(forwardRequest.params.messageAround ?? null, null, "the forward read is a cursor read, not a re-centre");
  assert.equal(forwardRequest.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(forwardRequest.params.contentLimit, 64 * 1024);
  assert.equal(
    forwardRequest.params.messageBefore,
    focusedEnd + SUBAGENT_PAGE,
    "the forward read pages from the window's own end",
  );
  assert.equal(forwardSummary.historyScope.id, DELEGATION, "the forward answer echoes the scope");
  assert(
    forwardSummary.returnedRows > 0 && forwardSummary.returnedRows <= SUBAGENT_PAGE,
    `the forward answer holds at most one page (${forwardSummary.returnedRows})`,
  );
  assert.equal(
    forwardSummary.messageStart,
    focusedEnd,
    "the forward page joins the window at its own end",
  );
  assert.equal(
    forwardSummary.messageEnd,
    forwardRequest.params.messageBefore,
    "the page ends where its cursor pointed",
  );
  assert.equal(forwardSummary.hasMoreBefore, true, "the appended window still states rows older than it");
  assert.equal(forwardSummary.hasMoreAfter, true, "the appended window still states rows newer than it");
  // The appended page is still inside run one, so it brings no new prompt:
  // the loaded interval grows by exactly the answer's rows.
  assert.equal(forwardSummary.childRows, forwardSummary.returnedRows, "the forward page is all delegate child rows");
  assert.equal(forwardSummary.returnedRows, SUBAGENT_PAGE, "the forward page is a whole bounded page inside the run");
  const forwardLoaded = forwardLoadedBefore + forwardSummary.returnedRows;
  await until(
    async () => (await tabState()).hydrationLoaded === forwardLoaded,
    "the append of the forward page",
    30_000,
  );
  // A second reader reach at the exact end while the appended rows are still
  // mounting reveals what is already loaded instead of spending another read.
  let sawAppendMounting = false;
  const appendDeadline = Date.now() + 5_000;
  while (Date.now() < appendDeadline) {
    const state = await tabState();
    if (state.hydrationState === "pending") {
      sawAppendMounting = true;
      const view = await forwardPointer();
      if (view) {
        await desktop.send("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: view.x, y: view.y, pointerType: "mouse",
        });
        await desktop.send("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: view.x, y: view.y,
          deltaX: 0, deltaY: 2_000, pointerType: "mouse",
        });
      }
      break;
    }
    if (state.hydrationLoaded >= forwardLoaded) break;
    await delay(40);
  }
  await awaitHydration("the appended delegate page");
  const forwardTab = await tabState();
  // The appended page's loaded interval is retained whole; its commits grow
  // the loaded count by the page and travel the mounted slice in bounded
  // steps. This reach's own slice of the commit probe states that shape:
  // no commit in it shrinks the loaded interval, mounts past the DOM bound,
  // or creates more than one step of new rows.
  const forwardCommits = await desktop.evaluate(
    `(globalThis.__scopedHydrationCommits ?? []).slice(${forwardProbeFrom}).map((commit) => ({
      added: commit.added,
      removed: commit.removed,
      attach: commit.attach === true,
      state: commit.state,
      mounted: commit.mounted,
      loaded: commit.loaded,
      anchorId: commit.anchorId,
      anchorOffset: commit.anchorOffset,
    }))`,
  );
  const forwardGrowthCommits = forwardCommits.filter((commit) => commit.added > 0);
  assert(forwardCommits.length > 0, "the appended page was sampled as commits");
  assert(
    forwardCommits.every((commit) => commit.loaded >= forwardLoadedBefore),
    `no appended commit shrinks the loaded interval (before ${forwardLoadedBefore}, samples ${forwardCommits.map((commit) => commit.loaded).join(",")})`,
  );
  assert.equal(
    forwardCommits.at(-1)?.loaded,
    forwardLoaded,
    "the appended commits end at exactly the loaded interval plus the appended page",
  );
  assert(
    forwardCommits.every(
      (commit) => commit.mounted > 0 && commit.mounted <= Math.min(commit.loaded, SUBAGENT_MOUNTED_BOUND),
    ),
    `no appended commit mounts past the DOM bound (${forwardCommits.map((commit) => commit.mounted).join(",")})`,
  );
  assert(
    forwardCommits.every((commit) => commit.added <= SUBAGENT_ROW_WINDOW_STEP_ROWS),
    `no appended commit creates more than one step of rows (${forwardCommits.map((commit) => commit.added).join(",")})`,
  );
  assert(
    forwardGrowthCommits.length >= 2,
    `the appended page mounts in more than one commit (${forwardGrowthCommits.length})`,
  );
  // The mounted slice after the append is one contiguous run-one interval
  // inside the retained loaded interval, and it still carries the target.
  const forwardOrdinal = Number((/^child-1-(\d+)$/.exec(forwardTab.rowIds[0] ?? "") ?? [])[1]);
  const forwardExpectedIds = Array.from(
    { length: forwardTab.rowIds.length },
    (_, offset) => `child-1-${forwardOrdinal + offset}`,
  );
  assert.deepEqual(
    forwardTab.rowIds,
    forwardExpectedIds,
    "the mounted slice is one contiguous interval and repeats no row",
  );
  assert(
    forwardTab.rowIds.length > 0 && forwardTab.rowIds.length <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
    `the appended window mounts a bounded slice (${forwardTab.rowIds.length} of ${forwardLoaded} loaded)`,
  );
  const forwardFocusReadStart = Number(scopedFocusRead.summary.messageIds[0].split("-").at(-1));
  assert(
    Number.isInteger(forwardFocusReadStart) &&
      forwardOrdinal >= forwardFocusReadStart &&
      forwardOrdinal + forwardTab.rowIds.length - 1 <
        forwardFocusReadStart + forwardLoadedBefore - 1 + forwardSummary.returnedRows,
    `the mounted slice lies inside the retained loaded interval (${forwardTab.rowIds[0]}..${forwardTab.rowIds.at(-1)} of ${forwardLoaded} loaded)`,
  );
  // The slice travelled to the loaded end behind the reader's reach, so the
  // focused target itself is no longer mounted; it is retained whole in the
  // loaded interval between the focus page's first row and the appended
  // page's last row, and the slice ends exactly on that last row.
  const forwardTargetOrdinal = Number(NESTED_TARGET.split("-").at(-1));
  assert(
    forwardTargetOrdinal >= forwardFocusReadStart &&
      forwardTargetOrdinal <
        forwardFocusReadStart + forwardLoadedBefore - 1 + forwardSummary.returnedRows,
    `the focused target stays inside the retained loaded interval (child-1-${forwardFocusReadStart}..child-1-${forwardFocusReadStart + forwardLoadedBefore - 2 + forwardSummary.returnedRows})`,
  );
  const forwardLastOrdinal = Number((/^child-1-(\d+)$/.exec(forwardTab.rowIds.at(-1) ?? "") ?? [])[1]);
  const forwardLoadedLastOrdinal =
    forwardFocusReadStart + forwardLoadedBefore - 2 + forwardSummary.returnedRows;
  assert(
    forwardOrdinal > forwardTargetOrdinal &&
      forwardLastOrdinal > forwardTargetOrdinal &&
      forwardLastOrdinal <= forwardLoadedLastOrdinal,
    `the mounted slice travelled past the focused target inside the loaded interval (${forwardTab.rowIds[0]}..${forwardTab.rowIds.at(-1)}; target ${NESTED_TARGET}; loaded end child-1-${forwardLoadedLastOrdinal})`,
  );
  assert.equal(forwardTab.jump, true, "the appended window still offers the jump control");
  assert.deepEqual(forwardTab.userPromptIds, [TASK_1], "the appended window inside the run still draws its one Task prompt");
  assert.deepEqual(forwardTab.taskBriefIds, [TASK_1], "the appended window inside the run still draws its one Task brief");
  assert.equal(forwardTab.hydrationState, "ready", "the mounted slice of the appended window is settled");
  assert.equal(
    forwardTab.hydrationLoaded,
    forwardLoaded,
    "the appended window retains every loaded row behind its bounded slice",
  );
  assert(
    forwardTab.hydrationMounted > 0 &&
      forwardTab.hydrationMounted <= Math.min(forwardLoaded, SUBAGENT_MOUNTED_BOUND),
    `the appended window mounts a bounded slice (${forwardTab.hydrationMounted} of ${forwardLoaded} loaded)`,
  );
  assert.equal(
    forwardRequests().length,
    1,
    `the exact-bottom reach spends exactly one forward request (${forwardRequests().length})`,
  );
  assert.equal(
    forwardReads().length,
    1,
    `the exact-bottom reach spends exactly one forward answer (${forwardReads().length})`,
  );
  const forwardAnchorAfter = forwardTab.anchor;
  await desktop.evaluate(`globalThis.__scopedProbeAnchorId = null`);
  // The travelling slice may cut the reach row out of the DOM once it has
  // passed it, so the settled anchor alone cannot state the append. The
  // probe pinned that row once the reach settled; from that pin on, every
  // appended commit either held it on its reach offset (while mounted) or
  // had already passed it, so the offset never jumps while the row is drawn.
  // Commits sampled before the pin named whichever row their own reading
  // line crossed, so they are outside this claim.
  const forwardPinnedCommits = forwardCommits.filter(
    (commit) => commit.anchorId === forwardAnchorAtReach?.id,
  );
  assert(
    forwardAnchorAtReach &&
      forwardPinnedCommits.length > 0 &&
      forwardPinnedCommits.some(
        (commit) =>
          commit.anchorOffset !== null &&
          Math.abs(commit.anchorOffset - forwardAnchorAtReach.offset) < 2,
      ) &&
      forwardPinnedCommits.every(
        (commit) =>
          commit.anchorOffset === null ||
          Math.abs(commit.anchorOffset - forwardAnchorAtReach.offset) < 2,
      ),
    `every pinned appended commit keeps the reach fragment on its offset while it is drawn (${forwardCommits
      .map((commit) => `${String(commit.anchorId)}=${String(commit.anchorOffset)}`)
      .join(",")}; reach ${forwardAnchorAtReach ? `${forwardAnchorAtReach.id}@${forwardAnchorAtReach.offset}` : "none"})`,
  );
  result.phases.searchForward = {
    from: { start: scopedFocusRead.summary.messageStart, end: focusedEnd },
    reach: { ...forwardReach.geometry, jump: forwardReach.jump },
    bottomProbe: result.phases.searchForwardBottomProbe,
    input: "CDP Input.dispatchMouseEvent mouseWheel; host response held until pre-commit measurement",
    request: compactEvent({ ...forwardRequest, summary: undefined }),
    page: compactEvent(forwardAnswer),
    after: {
      rows: forwardTab.rowIds.length,
      firstRow: forwardTab.rowIds[0] ?? null,
      lastRow: forwardTab.rowIds[forwardTab.rowIds.length - 1] ?? null,
      uniqueRows: new Set(forwardTab.rowIds).size,
      jump: forwardTab.jump,
      prompts: forwardTab.userPromptIds,
      hydration: { state: forwardTab.hydrationState, loaded: forwardTab.hydrationLoaded, mounted: forwardTab.hydrationMounted },
      anchor: forwardAnchorAfter,
    },
    appendBatches: {
      commits: forwardCommits.length,
      growth: forwardGrowthCommits.map((commit) => commit.added),
      maxGrowth: forwardCommits.reduce((max, commit) => Math.max(max, commit.added), 0),
    },
    sawAppendMounting,
    requests: forwardRequests().length,
    reads: forwardReads().length,
  };
  await desktop.screenshot("03a-search-forward.png");

  // ----------------- 3c. the jump reads the scope's newest page
  // It replaces the focused window with the tail page: one read, one contiguous
  // window, scrolled to the rows that read selected.
  const latestFrom = mark();
  await desktop.evaluate(`document.querySelector('.subagent-transcript-jump').click()`);
  const latestState = await until(
    async () => {
      const state = await _focusView();
      return state.lastRow === "child-3-c" && !state.focusVisible && state.distanceFromBottom !== null && state.distanceFromBottom < 2
        ? state
        : null;
    },
    "the newest delegate page after the jump",
    30_000,
  );
  assert.equal(latestState.uniqueRows, latestState.rows, "the newest page repeats no row");
  assert.equal(latestState.omittedMarker, false, "the tail window states no omission");
  const latestReads = readsFor(
    latestFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  ).map((event) => ({
    seq: event.seq,
    id: event.params?.historyScope?.id,
    messageBefore: event.params?.messageBefore ?? null,
    messageAround: event.params?.messageAround ?? null,
    messageLimit: event.params?.messageLimit,
    returnedRows: event.summary?.returnedRows,
    hasMoreBefore: event.summary?.hasMoreBefore,
  }));
  assert.equal(latestReads.length, 1, "the jump spends exactly one tail read");
  assert.equal(latestReads[0].id, DELEGATION, "the tail read stays inside the chain");
  assert.equal(latestReads[0].messageBefore, null, "the jump reads the newest page, not a cursor");
  assert.equal(latestReads[0].messageAround, null, "the jump does not re-centre the window");
  // The jump drew a bounded run first and settles its slice: the loaded
  // interval is the whole tail page the read selected (500 children plus
  // the chain's three run prompts), behind a bounded mounted slice.
  await awaitHydration("the jumped-to tail page");
  const latestTab = await tabState();
  assert.equal(latestReads[0].returnedRows, SUBAGENT_PAGE, "the jump reads one whole tail page");
  assert.equal(
    latestTab.hydrationLoaded,
    latestReads[0].returnedRows + 3,
    "the jump loads the tail page plus the chain's three run prompts",
  );
  assert(
    latestTab.hydrationMounted > 0 &&
      latestTab.hydrationMounted <= Math.min(latestTab.hydrationLoaded, SUBAGENT_MOUNTED_BOUND),
    `the jumped-to tail mounts a bounded slice (${latestTab.hydrationMounted} of ${latestTab.hydrationLoaded} loaded)`,
  );
  assert.equal(latestTab.rowIds.at(-1), "child-3-c", "the mounted slice ends at the chain tail");
  assert.equal(new Set(latestTab.rowIds).size, latestTab.rowIds.length, "the newest slice repeats no row");
  assert.deepEqual(
    latestTab.taskBriefIds,
    [TASK_1, TASK_2, TASK_3],
    "every run with a loaded child draws its prompt exactly once",
  );
  assert.deepEqual(
    latestTab.userPromptIds,
    [TASK_1, TASK_2, TASK_3],
    "the drawn user rows are the three runs' own Task rows",
  );
  assert.equal(latestTab.messageIds[0], TASK_1, "the root prompt stands separately above the slice cut inside its run");
  result.phases.searchLatest = { after: latestState, reads: latestReads };
  await desktop.screenshot("03b-search-latest.png");

  // ------------------------------------------- 4. older panel pages to head
  // The panel has no paging control: reaching its own top boundary continues
  // the one contiguous interval one page earlier, exactly the main
  // transcript's direction. Every page it reads stays in that interval.
  const olderPanelFrom = mark();
  const olderPanelReads = () =>
    readsFor(
      olderPanelFrom,
      (event) =>
        event.summary?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const olderPanelRequests = () =>
    hostRequests(olderPanelFrom).filter(
      (event) =>
        event.method === "session.get" &&
        event.params?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const panelAtBottom = () =>
    desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        return scroller
          ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2
          : false;
      })()`,
    );
  // A real upward wheel is the gesture that hands the viewport to the reader;
  // without it the pane is still following and a boundary reach would just be
  // re-bottomed.
  const drivePanelToTop = async () => {
    const before = await desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        if (!scroller) return null;
        const rect = scroller.getBoundingClientRect();
        const top = rect.top;
        const line = Math.min(120, scroller.clientHeight / 4);
        let anchor = null;
        for (const row of Array.from(scroller.querySelectorAll('[data-message-id]'))) {
          const box = row.getBoundingClientRect();
          if (box.height === 0 || box.bottom - top <= line) continue;
          anchor = { id: row.getAttribute('data-message-id'), offset: box.top - top };
          break;
        }
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + Math.min(rect.height / 2, 240),
          geometry: {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
          },
          anchor,
          promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
          promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
          hydration: {
            state: scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-state') ?? null,
            loaded: Number(scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-loaded') ?? '-1'),
            mounted: Number(scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-mounted') ?? '-1'),
          },
        };
      })()`,
    );
    if (!before) return { reached: false };
    const requestsBefore = olderPanelRequests().length;
    await desktop.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: before.x, y: before.y, pointerType: 'mouse',
    });
    // Hold the real host answer after the request reaches the proxy. The
    // boundary anchor is then measured before the older rows can prepend,
    // rather than sampled after an unknown read/merge delay.
    writeFileSync(proxy.gatePath, "hold older delegation read\n");
    try {
      let gesture = null;
      let preCommit = null;
      let request = null;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        await desktop.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: before.x, y: before.y,
          deltaX: 0, deltaY: -600, pointerType: 'mouse',
        });
        await delay(30);
        gesture = await desktop.evaluate(
          `(() => {
            const scroller = document.querySelector('.subagent-transcript-scroll');
            if (!scroller) return null;
            const top = scroller.getBoundingClientRect().top;
            const line = Math.min(120, scroller.clientHeight / 4);
            let anchor = null;
            for (const row of Array.from(scroller.querySelectorAll('[data-message-id]'))) {
              const box = row.getBoundingClientRect();
              if (box.height === 0 || box.bottom - top <= line) continue;
              anchor = { id: row.getAttribute('data-message-id'), offset: box.top - top };
              break;
            }
            return {
              scrollTop: scroller.scrollTop,
              scrollHeight: scroller.scrollHeight,
              clientHeight: scroller.clientHeight,
              anchor,
              promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
            };
          })()`,
        );
        request = olderPanelRequests().slice(requestsBefore)[0] ?? null;
        if (request) {
          preCommit = gesture;
          break;
        }
      }
      return {
        reached: true,
        before: before.geometry,
        beforeAnchor: before.anchor,
        beforePrompts: before.promptIds,
        hydrationBefore: before.hydration,
        gesture,
        preCommit,
        requestSeq: request?.seq ?? null,
        anchor: preCommit?.anchor ?? gesture?.anchor ?? null,
        input: 'CDP Input.dispatchMouseEvent mouseWheel; host response held until pre-commit measurement',
      };
    } finally {
      rmSync(proxy.gatePath, { force: true });
    }
  };
  // The first page is still settling its follow when the panel opens: wait for
  // its bottom before the first boundary reach.
  await until(panelAtBottom, "the panel's first page settles at its bottom", 30_000);
  await delay(200);
  let panelPages = 1;
  let panelRowsRead = firstPanelRead.summary.returnedRows;
  let panelMessageStart = firstPanelRead.summary.messageStart;
  const panelPagingTrace = [];
  while (panelPages < 30) {
    let next;
    let reach;
    for (let attempt = 0; attempt < 3 && !next; attempt += 1) {
      reach = await drivePanelToTop();
      assert.equal(reach.reached, true, "the panel transcript reaches its top boundary");
      try {
        next = await until(
          () => olderPanelReads()[panelPages - 1],
          `older delegate page ${panelPages}`,
          attempt === 0 ? 10_000 : 4_000,
        );
      } catch {
        // A reach the pane re-bottomed, or the chain's head: only the head
        // ends paging, and the first row says which one it was.
        const headState = await tabState();
        if (headState.hydrationLoaded === CHAIN_CHILD_TOTAL + 3 && headState.rowIds[0] === "child-1-0") break;
        if (attempt < 2) await delay(250);
      }
    }
    if (!next) break;
    assert.equal(next.params.messageBefore, panelMessageStart, "older panel read uses the page cursor");
    assert.equal(next.params.messageLimit, SUBAGENT_PAGE);
    assert.equal(next.params.contentLimit, 64 * 1024);
    assert.equal(next.summary.historyScope.id, DELEGATION);
    assert(next.summary.childRows === next.summary.returnedRows);
    panelRowsRead += next.summary.returnedRows;
    panelPages += 1;
    // The read arriving is not the merge: wait for the loaded interval to
    // grow by exactly this page (the interval already carries all three run
    // prompts from the tail page) before the next boundary reach, or the
    // pane still holds the page in flight.
    const expectedLoaded = panelRowsRead + 3;
    await until(
      async () => (await tabState()).hydrationLoaded === expectedLoaded,
      `the merge of delegate page ${panelPages}`,
      30_000,
    );
    panelMessageStart = next.summary.messageStart;
    await until(
      async () => (await tabState()).loading.ariaHidden === "true",
      `the loading indicator settles after delegate page ${panelPages}`,
      30_000,
    );
    // The page's prompts and anchor are only final once the mounted slice
    // has travelled to the region the reader is reading.
    await awaitHydration(`delegate page ${panelPages}`);
    const after = await tabState();
    // By this settled phase (merge, loading label, hydration) the pane has
    // already applied its reading hold for this page in the commit that
    // published the grown slice, so the anchor below is the settled one.
    if (panelPages <= 5) {
      const page = panelPages - 1;
      panelPagingTrace.push({
        page,
        input: reach.input,
        before: reach.before,
        beforeAnchor: reach.beforeAnchor,
        gesture: reach.gesture,
        hydrationBefore: reach.hydrationBefore,
        preCommit: reach.preCommit,
        requestSeq: reach.requestSeq,
        after: after.geometry,
        anchorBefore: reach.anchor,
        anchorAfter: after.anchor,
        promptsBefore: reach.beforePrompts,
        promptsDuring: reach.preCommit?.promptIds,
        userPromptIds: after.userPromptIds,
        briefDomStability: after.briefDomStability,
        taskBriefIds: after.taskBriefIds,
        loading: after.loading,
        scope: next.summary.historyScope,
        cursor: next.params.messageBefore,
        hydrationLoaded: after.hydrationLoaded,
        hydrationMounted: after.hydrationMounted,
      });
      assert(reach.preCommit?.anchor, "a pre-commit rendered fragment anchors each older page");
      assert.equal(reach.requestSeq, next.seq, "the measured boundary belongs to the held host request");
      assert.equal(
        reach.hydrationBefore.state,
        "ready",
        `page ${page} reveals every loaded row before it reads more history`,
      );
      assert.equal(after.anchor?.id, reach.preCommit.anchor.id, `page ${page} keeps the visible fragment identity`);
      assert(
        Math.abs(after.anchor.offset - reach.preCommit.anchor.offset) < 2,
        `page ${page} keeps the visible fragment offset (${reach.preCommit.anchor.offset} -> ${after.anchor.offset})`,
      );
      assertBriefDomStability(after, `page ${page}`);
      assert.equal(
        after.hydrationLoaded,
        expectedLoaded,
        `page ${page} retains every read row plus the three run prompts behind its slice`,
      );
      assert(
        after.hydrationMounted > 0 &&
          after.hydrationMounted <= Math.min(expectedLoaded, SUBAGENT_MOUNTED_BOUND),
        `page ${page} mounts a bounded slice (${after.hydrationMounted} of ${expectedLoaded} loaded)`,
      );
      // The reader sits at the loaded head of this page, inside run one:
      // exactly that run's prompt stands with the slice (separately above
      // it, or at its head on the page that reaches the chain's first row);
      // the resume prompts stay below the travelling slice, in loaded rows.
      assert.deepEqual(
        after.taskBriefIds,
        [TASK_1],
        `page ${page} draws the head run's prompt exactly once at its reading region`,
      );
      assert.deepEqual(
        after.userPromptIds,
        [TASK_1],
        `page ${page} draws that prompt as the run's own user row`,
      );
      assert.deepEqual(
        reach.preCommit?.promptIds,
        [TASK_1],
        `page ${page} shows only the head run's prompt at the top before the older page commits`,
      );
      assert.equal(after.loading.ariaHidden, "true", `page ${page} hides the settled loading label`);
      assert.equal(after.loading.labelVisibility, "hidden", `page ${page} removes the settled loading label visually`);
      assert.equal(after.loading.overflowAnchor, "none", `page ${page} excludes loading furniture from native anchoring`);
    }
  }
  assert.equal(
    panelPagingTrace.length,
    4,
    "three real-wheel older pages inside the run plus the page that reaches its head have a complete rendered trace",
  );
  // Every product-controlled commit this run spent - the panel's first bounded
  // mount, each wheel boundary page, the head entry, the distant focus read,
  // and the latest read - is asserted from the renderer's own sampled commits.
  // A replaced window is reported separately, so nothing is excused or filtered.
  result.phases.hydrationBatches = await assertHydrationBatches(
    `the delegate transcript after ${panelPagingTrace.length} older pages`,
  );
  assert.deepEqual(
    panelPagingTrace.map((page) => page.cursor),
    [
      firstPanelRead.summary.messageStart,
      firstPanelRead.summary.messageStart - SUBAGENT_PAGE,
      firstPanelRead.summary.messageStart - 2 * SUBAGENT_PAGE,
      firstPanelRead.summary.messageStart - 3 * SUBAGENT_PAGE,
    ],
    "real-wheel older reads progress through the stated page cursors",
  );
  const pagingDiagnostic = {
    pages: panelPages,
    tabRows: (await tabState()).rowIds.length,
    reads: olderPanelReads().map((event) => ({
      before: event.params.messageBefore ?? null,
      rows: event.summary?.returnedRows,
      start: event.summary?.messageStart,
    })),
  };
  assert.equal(
    panelRowsRead,
    CHAIN_CHILD_TOTAL,
    `older paging loads every chain child row once ${JSON.stringify(pagingDiagnostic)}`,
  );
  assert.equal(
    panelPages,
    Math.ceil(CHAIN_CHILD_TOTAL / SUBAGENT_PAGE),
    `${CHAIN_CHILD_TOTAL} child rows page as whole ${SUBAGENT_PAGE}-row reads plus a short head`,
  );
  await awaitHydration("the chain head window");
  const loadedTab = await tabState();
  const expectedMessageIds = [
    TASK_1,
    ...Array.from({ length: FIRST_RUN_CHILDREN }, (_, index) => `child-1-${index}`),
    TASK_2,
    ...Array.from({ length: 5 }, (_, index) => `child-2-${index}`),
    TASK_3,
    "child-3-a",
    "child-3-b",
    "child-3-c",
  ];
  // The loaded interval is every page read plus the three run prompts
  // (panelRowsRead above is the RPC-side child total); the DOM mounts the
  // bounded slice at the chain head the reader paged to.
  assert.equal(
    loadedTab.hydrationLoaded,
    CHAIN_CHILD_TOTAL + 3,
    "the retained interval keeps every child row plus the three run prompts",
  );
  assert(
    loadedTab.hydrationMounted > 0 &&
      loadedTab.hydrationMounted <= Math.min(loadedTab.hydrationLoaded, SUBAGENT_MOUNTED_BOUND),
    `the fully paged transcript mounts a bounded slice (${loadedTab.hydrationMounted} of ${loadedTab.hydrationLoaded} loaded)`,
  );
  assert.deepEqual(
    loadedTab.messageIds,
    expectedMessageIds.slice(0, loadedTab.messageIds.length),
    "the mounted slice is the chain head in true chain order",
  );
  assert.equal(loadedTab.rowIds[0], "child-1-0", "the mounted slice starts at the chain's first child row");
  assert.deepEqual(
    loadedTab.rowIds,
    Array.from({ length: loadedTab.rowIds.length }, (_, index) => `child-1-${index}`),
    "the mounted slice is the contiguous head interval and repeats no row",
  );
  assert.deepEqual(loadedTab.taskBriefIds, [TASK_1], "only the head run's prompt stands at the chain head slice");
  assert.deepEqual(loadedTab.userPromptIds, [TASK_1], "the drawn user row at the head is that run's own Task row");
  assertBriefDomStability(loadedTab, "the fully paged subagent transcript");
  assert(!loadedTab.messageIds.includes("root-user"), "the root main prompt is not scoped into the delegate");
  assert(!loadedTab.messageIds.includes("ordinary-0"), "ordinary main rows are not scoped into the delegate");
  assert(!loadedTab.messageIds.includes("tail-0"), "ordinary tail rows are not scoped into the delegate");
  assert(!loadedTab.messageIds.includes(TASK_WAIT), "the parent TaskWait row is not a delegate transcript row");
  assert.equal(new Set(loadedTab.rowIds).size, loadedTab.rowIds.length, "no row repeats");
  const retainedHeadId = "child-1-0";
  result.phases.panelPaging = {
    pages: panelPages,
    rows: panelRowsRead,
    retainedRows: loadedTab.rowIds.length,
    retainedHeadId,
    trace: panelPagingTrace,
    tab: loadedTab,
  };
  await desktop.screenshot("02-panel-full-chain.png");

  // --------------------------- 4b. the jump control re-bottoms the interval
  // The window already reaches the tail, so the control has nothing newer to
  // read: it hands the view back to the rows it holds, without a read.
  const headFrom = mark();
  await desktop.evaluate(`document.querySelector('.subagent-transcript-jump')?.click()`);
  const reloadedTab = await until(
    async () => {
      const tab = await tabState();
      const distance = await desktop.evaluate(
        `(() => {
          const scroller = document.querySelector('.subagent-transcript-scroll');
          return scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : Infinity;
        })()`,
      );
      return distance < 2 ? tab : null;
    },
    "the jump back to the bottom of the loaded interval",
    30_000,
  );
  // The jump re-bottoms the held interval: still every loaded row plus the
  // three prompts behind it, with the mounted slice travelling to the tail.
  assert.equal(
    reloadedTab.hydrationLoaded,
    CHAIN_CHILD_TOTAL + 3,
    "the jump keeps every loaded row plus the three run prompts",
  );
  assert(
    reloadedTab.hydrationMounted > 0 &&
      reloadedTab.hydrationMounted <= Math.min(reloadedTab.hydrationLoaded, SUBAGENT_MOUNTED_BOUND),
    `the jump mounts a bounded slice at the tail (${reloadedTab.hydrationMounted} of ${reloadedTab.hydrationLoaded} loaded)`,
  );
  assert.equal(
    readsFor(headFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "a window at the tail spends no read to reach its own bottom",
  );
  assert.equal(new Set(reloadedTab.rowIds).size, reloadedTab.rowIds.length, "no row repeats");
  assert.equal(reloadedTab.rowIds.at(-1), "child-3-c", "the newest chain segment is still the last row");
  assert.deepEqual(
    reloadedTab.taskBriefIds,
    [TASK_1, TASK_2, TASK_3],
    "the tail slice draws every run prompt exactly once",
  );
  result.phases.panelLatest = { tab: reloadedTab, reads: 0 };
  await desktop.screenshot("02b-panel-latest-recovered.png");

  // The reference state for the durability phases below is that loaded
  // interval: it reaches the scope's tail and is what the reopen and tail
  // refresh are compared against. The mounted slice may sit anywhere in
  // it, so the signature is the loaded count plus identity, and each
  // comparison below also proves the slice is a contiguous subsequence of
  // the chain's child sequence with no row repeated.
  const chainChildSequence = expectedMessageIds.filter((id) => id.startsWith("child-"));
  assert.equal(chainChildSequence.length, CHAIN_CHILD_TOTAL, "the derived chain sequence covers every child row");
  assert.deepEqual(chainChildSequence.slice(-MAIN_TAIL_PAGE_CHILD_IDS.length), MAIN_TAIL_PAGE_CHILD_IDS, "the fully paged chain ends with the eight children the opening facts page omitted");
  const assertLoadedPanel = (tab, label) => {
    assert.equal(tab.hydrationLoaded, CHAIN_CHILD_TOTAL + 3, `${label}: every loaded row plus the three run prompts is retained`);
    assert(
      tab.hydrationMounted > 0 && tab.hydrationMounted <= Math.min(tab.hydrationLoaded, SUBAGENT_MOUNTED_BOUND),
      `${label}: a bounded slice is mounted (${tab.hydrationMounted} of ${tab.hydrationLoaded} loaded)`,
    );
    assert.equal(new Set(tab.rowIds).size, tab.rowIds.length, `${label}: no row repeats`);
    const sliceStart = chainChildSequence.indexOf(tab.rowIds[0] ?? "");
    assert(sliceStart >= 0, `${label}: the mounted slice opens on a chain child row (${tab.rowIds[0] ?? "none"})`);
    assert.deepEqual(
      tab.rowIds,
      chainChildSequence.slice(sliceStart, sliceStart + tab.rowIds.length),
      `${label}: the mounted slice is one contiguous interval of the loaded chain`,
    );
  };
  assertLoadedPanel(reloadedTab, "the jumped-to loaded interval");

  const signature = {
    activeTabId: reloadedTab.activeTabId,
    status: reloadedTab.status,
    context: reloadedTab.context,
    hydrationLoaded: reloadedTab.hydrationLoaded,
  };

  // ----------------- 5. a finalized entry reopens without a panel read
  // The paging above ended on a durable answer, and no live publication has
  // touched the entry since: an answer only leaves the entry stale when a live
  // row arrived while that read was in flight. Closing the view keeps the
  // entry, so the reopen must draw the rows it already holds and spend no read.
  // This is the positive control the stale case below compares against.
  const finalizedFrom = mark();
  await desktop.evaluate(
    `document.querySelector('.work-panel-tab.active .work-panel-tab-close').click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the closed delegation surface",
  );
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the finalized delegation surface",
  );
  const finalizedTab = await until(
    async () => {
      const tab = await tabState();
      return tab.hydrationLoaded === signature.hydrationLoaded && tab.rowIds.length > 0 ? tab : null;
    },
    "the finalized cached rows",
  );
  assertLoadedPanel(finalizedTab, "a finalized reopen draws the cached loaded interval");
  assert.equal(finalizedTab.activeTabId, signature.activeTabId);
  const finalizedReads = readsFor(
    finalizedFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert.equal(finalizedReads.length, 0, "a finalized reopen spends no panel read");
  result.phases.reopenFinalized = { tab: finalizedTab, reads: 0 };

  // ------------------------- 6. main window change/restore keeps the panel
  const stableFrom = mark();
  await driveMainScroll({ position: "end", untilTasks: [TASK_3] });
  await driveMainScroll({ position: "start", untilTasks: [TASK_1] });
  await delay(400);
  await awaitHydration("the panel after the main window change");
  const afterMainChange = await tabState();
  assert.equal(afterMainChange.activeTabId, signature.activeTabId);
  assert.equal(afterMainChange.status, signature.status);
  assert.equal(afterMainChange.context, signature.context);
  assertLoadedPanel(afterMainChange, "the panel after the main window change");
  assert.equal(readsFor(stableFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0);
  result.phases.mainWindowChange = { stable: true, reads: 0, tab: afterMainChange };

  // Re-select the same session: a fresh main window, not a fresh panel page.
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "reopened main window",
  );
  await delay(500);
  await awaitHydration("the reopened panel");
  const afterReselect = await tabState();
  assertLoadedPanel(afterReselect, "re-selecting the session keeps the loaded panel interval");
  assert.equal(afterReselect.activeTabId, signature.activeTabId);
  assert.equal(readsFor(stableFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0);
  result.phases.mainReselect = { tab: afterReselect };

  // ----------------------------------------------- 6. session switch/restore
  const bRow = `[data-sidebar-session-row="${SESSION_B}"]`;
  const switchFrom = mark();
  await desktop.evaluate(`document.querySelector(${JSON.stringify(bRow)}).click()`);
  const ordinaryRead = await until(
    () => readsFor(switchFrom, (event) => event.summary?.id === SESSION_B)[0],
    "the ordinary session's read",
  );
  assert.equal(ordinaryRead.params.historyScope.kind, "main");
  assert.equal(ordinaryRead.params.messageLimit, 100);
  assert.equal(ordinaryRead.summary.returnedRows, 3);
  assert.equal(ordinaryRead.summary.childRows, 0);
  await until(
    () =>
      desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the other session has no delegate surface",
    20_000,
  );
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the restored delegate surface",
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "the restored main window",
  );
  await delay(500);
  await awaitHydration("the restored panel");
  const restoredTab = await tabState();
  assertLoadedPanel(restoredTab, "session restore keeps every loaded panel row");
  assert.equal(restoredTab.status, signature.status);
  assert.equal(restoredTab.activeTabId, signature.activeTabId);
  // Restoring the session may re-publish its live rows, which marks the entry
  // stale; the tab then refreshes its tail once instead of trusting the old
  // page. That is one bounded read, never an older page.
  const switchPanelReads = readsFor(
    switchFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert(
    switchPanelReads.length <= 1,
    `a session restore spends at most one bounded tail refresh (${switchPanelReads.length})`,
  );
  for (const read of switchPanelReads) {
    assert.equal(read.params.messageLimit, SUBAGENT_PAGE);
    assert.equal(read.params.messageBefore, undefined, "a restore never asks for an older page");
    assert.equal(read.params.messageAround, undefined, "a restore never re-centres a search");
    assert(read.summary.returnedRows <= SUBAGENT_PAGE, "the refresh stays inside one page");
    assert(read.summary.childRows === read.summary.returnedRows);
  }
  result.phases.sessionSwitch = {
    ordinaryRead: compactEvent(ordinaryRead),
    restoredTab,
    delegationReads: switchPanelReads.length,
    refreshRead: switchPanelReads[0] ? compactEvent(switchPanelReads[0]) : null,
  };

  // ------------------------------------- 7. alias opens the same chain tab
  const aliasFrom = mark();
  await driveMainScroll({ position: "end", untilTasks: [TASK_2] });
  await awaitHydration("the chain before the alias");
  const beforeAlias = await tabState();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_2}"] button.subagent-task-card').click()`,
  );
  await delay(500);
  await awaitHydration("the chain after the alias");
  const aliasTab = await tabState();
  assert.equal(aliasTab.activeTabId, beforeAlias.activeTabId, "a resumed Task identity resolves onto the open tab");
  assertLoadedPanel(aliasTab, "the alias keeps the loaded panel interval");
  assert.equal(aliasTab.hydrationLoaded, beforeAlias.hydrationLoaded, "the alias does not reload the panel chain");
  assert.equal(readsFor(aliasFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0, "an alias spends no panel read");
  result.phases.alias = { tab: aliasTab, reads: 0 };

  // --------------- 8. a live-touched entry refreshes one tail page on reopen
  // Closing the view keeps the facts the panel already read. Re-publishing the
  // active session's live rows while the view is closed is the production
  // transition that marks the entry stale: a live `Task` row of the chain
  // arrives after its last durable answer. The reopen is therefore a latest
  // read — one newest page, which extends the window when it is adjacent and
  // becomes the window when it is not — and it never asks for an older page or
  // re-centres. The first case above is the control.
  const closeFrom = mark();
  await desktop.evaluate(
    `document.querySelector('.work-panel-tab.active .work-panel-tab-close').click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the closed delegation surface",
  );
  assert.equal(
    readsFor(closeFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "closing the tab spends no panel read",
  );

  // With the tab closed, the session's live rows reach the cached entry without
  // any ensure. Switching away and back re-publishes this session's live `Task`
  // rows; the closed tab stays closed across that publication.
  const republishFrom = mark();
  await desktop.evaluate(`document.querySelector(${JSON.stringify(bRow)}).click()`);
  const republishOrdinaryRead = await until(
    () => readsFor(republishFrom, (event) => event.summary?.id === SESSION_B)[0],
    "the ordinary session's re-publication read",
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the other session still has no delegate surface",
  );
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  const republishMainRead = await until(
    () =>
      readsFor(
        republishFrom,
        (event) =>
          event.summary?.id === SESSION_A && event.summary?.historyScope?.kind === "main",
      )[0],
    "the restored main read",
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "the restored main window for the stale reopen",
  );
  assert.equal(
    await desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    false,
    "a closed delegate tab stays closed across the session restore",
  );
  await driveMainScroll({ position: "start", untilTasks: [TASK_1] });
  assert.equal(
    readsFor(closeFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "the live re-publication spends no panel read while the tab is closed",
  );

  const reopenFrom = mark();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the reopened delegation surface",
  );
  const staleRead = await until(
    () => readsFor(reopenFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the stale entry's tail refresh",
  );
  // The answer arriving is not the merge: wait for the pane to draw the rows it
  // already held before reading the settled state.
  await until(
    async () => {
      const tab = await tabState();
      return tab.rowIds.at(-1) === "child-3-c";
    },
    "the stale tail refresh merge",
  );
  await awaitHydration("the refreshed tail page");
  const staleTab = await tabState();
  const staleReads = readsFor(
    closeFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert.equal(staleReads.length, 1, "a stale reopen spends exactly one panel read");
  assert.equal(staleRead.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(staleRead.params.contentLimit, 64 * 1024);
  assert.equal(staleRead.params.messageBefore, undefined, "a stale reopen never asks for an older page");
  assert.equal(staleRead.params.messageAround, undefined, "a stale reopen never re-centres");
  assert.equal(staleRead.params.historyScope.id, DELEGATION, "the refresh keeps the chain scope");
  assert.equal(staleRead.summary.historyScope.id, DELEGATION);
  assert(staleRead.summary.returnedRows <= SUBAGENT_PAGE, "the refresh stays inside one page");
  assert.equal(staleRead.summary.childRows, staleRead.summary.returnedRows);
  // The recorded id list is compacted once a page holds more than 130 rows, so
  // the exact identity of every row is only available on the compact flag.
  assert(
    staleRead.summary.messageIdsCompacted ||
      staleRead.summary.messageIds.every((id) => id.startsWith("child-")),
    "no parent or other session row joins the tail page",
  );
  assert.deepEqual(
    staleRead.summary.historyContextIds,
    [TASK_1, TASK_2, TASK_3],
    "only the chain's Task context accompanies the tail",
  );
  assert(
    staleRead.summary.messageStart >= CHAIN_SELECTION_START &&
      staleRead.summary.messageEnd <= CHAIN_SELECTION_END,
    `the tail page lies inside the chain's own selected range, so every row merges over a held row (${staleRead.summary.messageStart}..${staleRead.summary.messageEnd})`,
  );
  assertLoadedPanel(staleTab, "the refresh merges over the held interval without a reset");
  assert.equal(staleTab.rowIds.at(-1), "child-3-c");
  assert.equal(staleTab.activeTabId, signature.activeTabId);
  assert.equal(staleTab.status, signature.status);
  result.phases.reopenStale = {
    tab: staleTab,
    reads: staleReads.length,
    read: compactEvent(staleRead),
    republished: {
      ordinaryRead: compactEvent(republishOrdinaryRead),
      mainRead: compactEvent(republishMainRead),
    },
  };


  // ------------------------------------------------- rest: stop desktop cleanly
  const consoleErrorsBeforeSettlement = desktop.consoleErrors.slice();
  const exceptionsBeforeSettlement = desktop.exceptions.slice();
  result.evidence.consoleErrorsBeforeSettlement = consoleErrorsBeforeSettlement;
  result.evidence.exceptionsBeforeSettlement = exceptionsBeforeSettlement;
  await desktop.screenshot("04-before-settlement.png");
  // The restarted renderer cannot see this renderer's probe samples, so
  // retain them (and their large-page bounded-first-run verdict) now, while
  // this renderer is still alive.
  const firstRenderer = await cacheFirstRendererHydration();
  result.phases.hydrationBatchesFirstRenderer = firstRenderer.batches;
  await stopDesktop();

  // --------------------------------- 10. append settlement through host RPC
  lifecycle.assertCanLaunch("settlement host");
  host = new Host(REAL_HOST, dataDir);
  trackedHost = lifecycle.trackHost(host, "settlement-host");
  await host.start();
  const beforeSettle = await host.call("session.get", { id: SESSION_A });
  const recovery = await import("../packages/agent-runtime/dist/delegation-recovery.js");
  const recoveredBefore = recovery.buildRecoveredDelegations(beforeSettle.session.messages);
  const interrupted = recoveredBefore.find((entry) => entry.delegationId === "delegation-3");
  assert(interrupted, "the running launch row is catalogued before settlement");
  assert.equal(interrupted.status, "interrupted", "an unsettled run is not phantom running");
  assert.equal(interrupted.statusSource, "task-row");
  assert.equal(
    recoveredBefore.find((entry) => entry.delegationId === WAIT_DELEGATION)?.report,
    TASKWAIT_REPORT,
    "the TaskWait batch text is recovered verbatim from the real host answer",
  );
  assert.equal(
    recoveredBefore.find((entry) => entry.delegationId === WAIT_DELEGATION)?.reportSource,
    "taskwait-result",
  );

  const launchRow = beforeSettle.session.messages.find((row) => row.id === TASK_3);
  assert(launchRow, "the launch Task row is in the real transcript answer");
  const checkpoint = {
    version: 1,
    delegateSessionId: SESSION_A,
    delegationId: "delegation-3",
    sourceToolCallId: CALL_3,
    agentName: "explorer",
    generation: 1,
    throughRowId: "child-3-b",
    summary: "Handoff checkpoint summary recorded for the resumed segment.",
    originalTask: "Trace why the session cache misses after a restart.",
    directives: [{ text: "continue with the cache trace" }],
    installedAt: isoAt(50),
  };
  const settledRow = {
    ...launchRow,
    toolStatus: "success",
    toolCompletedAt: isoAt(60),
    toolResult: {
      ...launchRow.toolResult,
      details: {
        ...launchRow.toolResult.details,
        status: "completed",
        completedAt: 43_000,
        result: FINAL_REPORT,
        turns: 2,
        toolCalls: 3,
        contextTokens: 2048,
        handoffCheckpoint: checkpoint,
      },
    },
  };
  await host.call("session.appendMessage", { sessionId: SESSION_A, message: settledRow });
  const transcriptAfter = readFileSync(transcriptPath);
  assert(existsSync(sidecarPath), "the settlement writes the sidecar next to the transcript");
  const sidecars = transcriptFiles(dataDir).filter((path) => path.endsWith(".snapshots.jsonl"));
  assert.equal(sidecars.length, 1, `one snapshot sidecar exists (${sidecars.length})`);
  assert.equal(sidecars[0], sidecarPath, "the one sidecar belongs to the delegate-heavy session");
  const sidecarLines = readFileSync(sidecarPath, "utf8").split("\\n").filter(Boolean);
  assert.equal(sidecarLines.length, 1, "the settlement appends one accepted snapshot");
  const sidecarLine = JSON.parse(sidecarLines[0]);
  assert.equal(sidecarLine.schema, 1);
  assert.equal(sidecarLine.sessionId, SESSION_A);
  assert.equal(sidecarLine.callId, CALL_3, "the snapshot is keyed by the resumed call");
  assert.equal(sidecarLine.delegationId, "delegation-3");
  const sidecarBlock = sidecarLine.message.blocks.find((block) => block.type === "tool_call");
  assert(sidecarBlock, "the stored snapshot keeps the Task tool_call block");
  assert.equal(sidecarBlock.args.resume, WAIT_DELEGATION, "the launch args stay the row's authority");
  assert.equal(sidecarBlock.result.details.status, "completed");
  assert.equal(sidecarBlock.result.details.handoffCheckpoint.generation, 1);
  assert.equal(sidecarBlock.result.details.handoffCheckpoint.throughRowId, "child-3-b");
  const afterSettle = await host.call("session.get", { id: SESSION_A });
  const settledTask = afterSettle.session.messages.find((row) => row.id === TASK_3);
  assert.equal(settledTask.toolResult.details.status, "completed", "full re-read returns the settled Task");
  assert.equal(settledTask.toolResult.details.result, FINAL_REPORT, "the full report is verbatim");
  assert.equal(settledTask.toolResult.details.handoffCheckpoint.generation, 1);
  const recoveredAfter = recovery.buildRecoveredDelegations(afterSettle.session.messages);
  const settled = recoveredAfter.find((entry) => entry.delegationId === "delegation-3");
  assert.equal(settled.status, "completed");
  assert.equal(settled.report, FINAL_REPORT, "restart report falls back to the delegate's final row");
  assert.equal(settled.reportSource, "delegate-message");
  assert.equal(settled.handoffCheckpoint?.generation, 1);
  // Progress -> completed heartbeat recovery, on the real host's settled
  // answer extended with wire-shaped rows for a fresh delegation: a running
  // TaskWait snapshot (its `report` is a heartbeat line in the true
  // `snapshotWaitRecord` shape) lands before the completed batch. Recovery
  // must report the completed batch, never the heartbeat that preceded it.
  // The rows are appended to the host-read array in memory, not persisted:
  // host persistence of TaskWait batches is already proven above through
  // TASKWAIT_REPORT, and persisting here would shift the restart phase's
  // bounded tail page.
  const HB_DELEGATION = "delegation-heartbeat";
  const HB_HEARTBEAT = "explorer (delegation-heartbeat) running, 3s, 1 turns, 0 tool calls";
  const HB_REPORT = "Heartbeat case completed batch: the settled report the parent read after the progress snapshot.";
  const hbWaitRow = (id, callId, status, report) =>
    message(id, "tool", "", {
      toolName: "TaskWait",
      toolCallId: callId,
      toolStatus: "success",
      toolResult: {
        content: [{ type: "text", text: report }],
        details: {
          delegations: [
            {
              delegationId: HB_DELEGATION,
              agent: "explorer",
              status,
              report,
              startedAt: 1_000,
              completedAt: 43_000,
            },
          ],
        },
      },
    });
  const recoveredHeartbeat = recovery.buildRecoveredDelegations([
    ...afterSettle.session.messages,
    taskRow("hb-task-msg", "hb-call-1", HB_DELEGATION, "running", undefined),
    hbWaitRow("hb-wait-running", "hb-wait-call-1", "running", HB_HEARTBEAT),
    childRow("hb-child-final", "Heartbeat case child final row.", "hb-call-1"),
    hbWaitRow("hb-wait-done", "hb-wait-call-2", "completed", HB_REPORT),
  ]);
  const hbEntry = recoveredHeartbeat.find((entry) => entry.delegationId === HB_DELEGATION);
  assert(hbEntry, "the heartbeat delegation is catalogued after restart-shaped recovery");
  assert.equal(hbEntry.status, "completed", "the completed batch settles the recovered delegation");
  assert.equal(hbEntry.report, HB_REPORT, "recovery reports the completed batch verbatim");
  assert.equal(hbEntry.reportSource, "taskwait-result", "the completed batch, not the heartbeat or the child row, is the report source");
  assert.notEqual(hbEntry.report, HB_HEARTBEAT, "the running heartbeat never wins over the later completed batch");
  await trackedHost.stop();
  trackedHost = null;
  host = null;
  result.phases.settlement = {
    transcript: {
      beforeSha256: result.evidence.transcriptBefore.sha256,
      afterSha256: sha256(transcriptAfter),
      bytes: transcriptAfter.length,
      prefixEqual: true,
    },
    sidecar: {
      path: relative(tempRoot, sidecars[0]),
      lines: sidecarLines.length,
      schema: sidecarLine.schema,
      callId: sidecarLine.callId,
      delegationId: sidecarLine.delegationId,
      status: sidecarBlock.result.details.status,
      checkpointGeneration: sidecarBlock.result.details.handoffCheckpoint.generation,
    },
    recoveredBefore: recoveredBefore.map((entry) => ({
      delegationId: entry.delegationId,
      status: entry.status,
      statusSource: entry.statusSource,
      reportSource: entry.reportSource,
      reportMatches: entry.report === TASKWAIT_REPORT || entry.report === FINAL_REPORT,
    })),
    recoveredAfter: recoveredAfter.map((entry) => ({
      delegationId: entry.delegationId,
      status: entry.status,
      statusSource: entry.statusSource,
      reportSource: entry.reportSource,
      reportMatches: entry.report === TASKWAIT_REPORT || entry.report === FINAL_REPORT,
    })),
    settledTask: {
      status: settledTask.toolResult.details.status,
      resultLength: settledTask.toolResult.details.result.length,
      resultMatches: settledTask.toolResult.details.result === FINAL_REPORT,
      checkpointGeneration: settledTask.toolResult.details.handoffCheckpoint.generation,
    },
  };

  // ------------------------------------ 11. restart profile + host, read again
  // A restart may restore the last session on its own, so the main read can
  // arrive during boot, before any click. Mark the boot first and accept the
  // restore read and a click-triggered read alike.
  const restartBootFrom = mark();
  await launchDesktop();
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector(${JSON.stringify(aRow)}))`),
    "sidebar after restart",
    60_000,
  );
  const autoRestored = await desktop.evaluate(
    `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
  );
  if (!autoRestored) {
    await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  }
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "settled main transcript after restart",
    60_000,
  );
  const restartMainRead = await until(
    () =>
      readsFor(
        restartBootFrom,
        (event) =>
          event.summary?.id === SESSION_A && event.summary?.historyScope?.kind === "main",
      )[0],
    "the restart main read",
    30_000,
  );
  result.evidence.restartBootRestored = autoRestored;
  const restoredTask = restartMainRead.summary.taskRows.find((row) => row.id === TASK_3);
  assert.equal(restoredTask.status, "completed", "the current card reads the settled status after restart");
  assert.equal(restoredTask.checkpointGeneration, 1);
  const cardState = await desktop.evaluate(
    `(() => {
      const row = document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]');
      return row ? { outcome: row.getAttribute('data-outcome'), text: row.textContent } : null;
    })()`,
  );
  assert.equal(cardState.outcome, "completed", "the rendered card outcome is settled");
  const fullRestart = await desktop.evaluate(
    `window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, ${JSON.stringify({ id: SESSION_A })})`,
  );
  assert.equal(fullRestart.ok, true);
  const restartTask = fullRestart.data.session.messages.find((row) => row.id === TASK_3);
  assert.equal(restartTask.toolResult.details.status, "completed");
  assert.equal(restartTask.toolResult.details.result, FINAL_REPORT);
  assert.equal(restartTask.toolResult.details.handoffCheckpoint.generation, 1);
  assert.equal(
    fullRestart.data.session.messages.some(
      (row) => row.id === TASK_3 && row.toolResult.details.status === "running",
    ),
    false,
    "no phantom running row survives",
  );
  const restartPanelFrom = mark();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_3}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "restarted delegation tab",
  );
  const restartPanelRead = await until(
    () =>
      readsFor(restartPanelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the restarted panel read",
  );
  assert.equal(restartPanelRead.params.historyScope.id, "delegation-3", "the alias opens the same chain");
  assert.equal(restartPanelRead.summary.historyScope.id, DELEGATION, "the backend echoes the canonical chain");
  assert(
    restartPanelRead.summary.historyContextIds.includes(TASK_3),
    "the settled Task arrives as context",
  );
  await awaitHydration("the restarted panel's page");
  const restartPanelTab = await tabState();
  assert.match(restartPanelTab.status, /Complet|Settled|Done/i);
  assert(!restartPanelTab.failed);
  result.phases.restart = {
    mainRead: compactEvent(restartMainRead),
    card: cardState,
    fullTask: {
      status: restartTask.toolResult.details.status,
      resultMatches: restartTask.toolResult.details.result === FINAL_REPORT,
      checkpointGeneration: restartTask.toolResult.details.handoffCheckpoint.generation,
      phantomRunning: false,
    },
    panelRead: compactEvent(restartPanelRead),
    panelTab: restartPanelTab,
  };
  result.evidence.consoleErrorsRestart = desktop.consoleErrors.slice();
  result.evidence.exceptionsRestart = desktop.exceptions.slice();
  await desktop.screenshot("05-restart-settled-card.png");
  await desktop.screenshot("06-restart-settled-panel.png");

  } // end default 19-phase journey

  // -------------------------------------------------------------- evidence
  // Shared finalization for both modes. The hydration-batch judgment is
  // default-journey-only: each renderer lifecycle is judged on its own
  // samples (the first renderer's cached samples already passed the
  // large-page bounded-first-run assertion before it stopped; the
  // restarted renderer re-reads only one tail page, so it is asserted
  // for a ready bounded page).
  if (!LARGE_PAYLOAD && !DELEGATION_RUNS_MODE) {
    assert(firstRendererHydration, "the first renderer's hydration samples were retained before restart");
    const restartHydrationBatches = await assertHydrationBatches("the restarted renderer", { largePage: false });
    finalHydrationBatches = {
      firstRenderer: firstRendererHydration.batches,
      restartedRenderer: restartHydrationBatches,
    };
    result.phases.hydrationBatchesFinal = finalHydrationBatches;
  }
  const provenanceAtFinish = captureProvenance();
  result.testedSource = {
    ...provenanceAtFinish,
    atStart: provenanceAtStart,
    atFinish: provenanceAtFinish,
    changedDuringRun: provenanceAtStart.sourceSha256 !== provenanceAtFinish.sourceSha256,
  };
  result.checkedAt = new Date().toISOString();
  result.allReads = hostEvents(0)
    .filter((event) => event.method === "session.get")
    .map((event) => ({
      seq: event.seq,
      historyScope: event.params?.historyScope ?? null,
      messageBefore: event.params?.messageBefore ?? null,
      messageAround: event.params?.messageAround ?? null,
      messageLimit: event.params?.messageLimit ?? null,
      contentLimit: event.params?.contentLimit ?? null,
      delegationRuns: event.params?.delegationRuns ?? null,
      projectChildFacts: event.params?.projectChildFacts ?? null,
      delegationRunsEcho: event.summary?.delegationRunsEcho ?? null,
      returnedRows: event.summary?.returnedRows ?? null,
      childRows: event.summary?.childRows ?? null,
      hasMoreBefore: event.summary?.hasMoreBefore ?? null,
    }));
  const rendererErrors = DELEGATION_RUNS_MODE
    ? delegationRunsRendererErrors
    : LARGE_PAYLOAD
      ? largeRendererErrors
      : { consoleErrors: desktop.consoleErrors, exceptions: desktop.exceptions };
  assert(rendererErrors, "renderer errors were captured before finalization");
  assert.equal(
    rendererErrors.consoleErrors.length + rendererErrors.exceptions.length,
    0,
    `console errors/exceptions in the ${DELEGATION_RUNS_MODE ? "delegation-runs" : LARGE_PAYLOAD ? "large-payload" : "restarted"} renderer: ${JSON.stringify([
      ...rendererErrors.consoleErrors,
      ...rendererErrors.exceptions,
    ])}`,
  );
  if (!LARGE_PAYLOAD && !DELEGATION_RUNS_MODE) {
    assert.equal(
      result.evidence.consoleErrorsBeforeSettlement.length + result.evidence.exceptionsBeforeSettlement.length,
      0,
      `console errors/exceptions before settlement: ${JSON.stringify([
        ...result.evidence.consoleErrorsBeforeSettlement,
        ...result.evidence.exceptionsBeforeSettlement,
      ])}`,
    );
  }
  const logCopy = join(artifactDir, "host-rpc.jsonl");
  writeFileSync(logCopy, readFileSync(proxy.logPath));
  writeFileSync(join(artifactDir, "scoped-history-real-host.json"), JSON.stringify(result, null, 2));
  const defects = result.defects ?? [];
  console.log(
    "SCOPED_HISTORY_REAL_HOST " +
      JSON.stringify({
        ok: defects.length === 0,
        phases: Object.keys(result.phases),
        defects: defects.map((defect) => defect.id),
        evidence: {
          head: result.testedSource.head,
          base: result.testedSource.base,
          baseRef: result.testedSource.baseRef,
          worktreeState: result.testedSource.worktreeStateSha256.slice(0, 16),
          sourceSha256: result.testedSource.sourceSha256.slice(0, 16),
          untrackedFiles: result.testedSource.untrackedFiles,
          statusEntries: result.testedSource.worktreeStatusEntries,
          host: result.testedSource.hostSha256.slice(0, 12),
          renderer: result.testedSource.rendererIndexSha256.slice(0, 12),
          rendererEntry: result.testedSource.rendererEntry,
          mainReads: result.allReads.filter((read) => read.historyScope?.kind === "main").length,
          delegationReads: result.allReads.filter((read) => read.historyScope?.kind === "delegation").length,
          mode: DELEGATION_RUNS_MODE ? "delegation-runs" : LARGE_PAYLOAD ? "large-payload" : "default",
          sidecar: result.phases.settlement?.sidecar ?? null,
          transcriptPrefixEqual: LARGE_PAYLOAD || DELEGATION_RUNS_MODE ? null : true,
          hydrationBatches: finalHydrationBatches,
          largePayload: result.evidence.largePayload ?? null,
          delegationRuns: result.evidence.delegationRuns ?? null,
        },
        artifacts: artifactDir,
      }),
  );
  if (defects.length > 0) process.exitCode = 1;
} catch (error) {
  result.failure = error?.stack ?? String(error);
  try {
    const atFinish = captureProvenance();
    result.testedSource.atFinish = atFinish;
    result.testedSource.changedDuringRun =
      provenanceAtStart.sourceSha256 !== atFinish.sourceSha256;
  } catch {
    // The start snapshot still names the tested HEAD, base, and binaries.
  }
  try {
    if (desktop) {
      result.consoleErrors = desktop.consoleErrors;
      result.exceptions = desktop.exceptions;
      await desktop.screenshot("failure.png").catch(() => undefined);
    }
    if (existsSync(proxy.logPath)) {
      writeFileSync(join(artifactDir, "host-rpc-failure.jsonl"), readFileSync(proxy.logPath));
    }
    result.desktopOutput = desktopOutput.slice(-6_000);
    writeFileSync(join(artifactDir, "scoped-history-real-host-failure.json"), JSON.stringify(result, null, 2));
  } catch {
    // Failure evidence is best effort; the original error is authoritative.
  }
  console.error(`SCOPED_HISTORY_REAL_HOST ${JSON.stringify({ ok: false, failure: result.failure })}`);
  process.exitCode = 1;
} finally {
  noteCleanupOutcome(await lifecycle.cleanup("finally"), {
    label: "scoped-history-real-host",
  });
}
} catch (error) {
  // Errors from before the main try are setup failures. Errors that
  // reach here after the main try was entered were already handled and
  // cleaned up by its catch/finally (cleanup is idempotent), so they
  // are not relabeled as setup failures or cleaned up a second time.
  if (!mainTryEntered) {
    if (lifecycle) {
      noteCleanupOutcome(await lifecycle.cleanup("setup-failure"), {
        label: "scoped-history-real-host",
      });
    }
    console.error(
      `SCOPED_HISTORY_REAL_HOST setup failed: ${error?.stack ?? String(error)}` +
        (tempRoot ? ` (owned temporary directory: ${tempRoot})` : ""),
    );
  } else {
    console.error(
      `SCOPED_HISTORY_REAL_HOST run failed outside its main catch: ${error?.stack ?? String(error)}`,
    );
  }
  if (!process.exitCode) process.exitCode = 1;
  throw error;
}
