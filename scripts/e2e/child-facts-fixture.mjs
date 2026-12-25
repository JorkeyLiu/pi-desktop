/**
 * Direct fixture + independent oracle for the `projectChildFacts`
 * contract scenario in `scripts/e2e-scoped-history-real-host.mjs`.
 *
 * The oracle is a test-side fold over a full, unprojected bounded-main
 * page. It deliberately does NOT call any production host helper; it
 * re-derives the published semantics from the canonical renderer rules:
 *   - run facts / answer presence: `delegateRunItems` +
 *     `delegateRowHasRunFacts` in `apps/desktop/src/lib/assistant-turns.ts`
 *     (tool rows always contribute; user rows contribute on content/error;
 *     every other role contributes on thinking/content/error, with the
 *     answer branch being content/error on a non-tool, non-user row);
 *   - content presence: `messageContentFacts` in
 *     `apps/desktop/src/lib/transcript-summary.ts` (trimmed non-empty);
 *   - latest valid usage: `isValidChildAssistant` in
 *     `apps/desktop/src/lib/subagent-metrics-values.ts` (assistant row,
 *     usage occupancy > 0) with `contextOccupancyTokens` from
 *     `apps/desktop/src/lib/context-usage.ts` (input + output + cache
 *     read/write, falling back to the reported total).
 * Retention rules mirror the published Host contract: structural
 * delegation-start `Task` rows stay at every depth; only plain cold
 * children whose parent resolves unambiguously to one retained Task row
 * (and which were not reached through a nested-parent lineage) are
 * omitted; everything else (unknown parent, duplicated call id,
 * nested-parent lineage, already-reduced rows, unsupported shapes such
 * as attachments or steering flags) stays exactly as it was.
 */

export const FACTS_SESSION = "childfacts-structural";
export const FACTS_CALL_MAIN = "call-main";
export const FACTS_DELEGATION_MAIN = "delegation-main";
export const FACTS_ROUNDTRIP_TOKEN = "FACTS_ROUNDTRIP_TOKEN";

export const FACTS_USAGE_OP1 = {
  inputTokens: 11,
  outputTokens: 7,
  totalTokens: 18,
  operationId: "op-1",
  operations: [
    { inputTokens: 5, outputTokens: 3, totalTokens: 8, operationId: "op-0" },
    { inputTokens: 11, outputTokens: 7, totalTokens: 18, operationId: "op-1" },
  ],
};
export const FACTS_USAGE_ZERO = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  operationId: "op-zero",
  operations: [
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, operationId: "op-zero" },
  ],
};
export const FACTS_USAGE_FINAL = {
  inputTokens: 3,
  outputTokens: 4,
  cacheReadTokens: 5,
  totalTokens: 12,
  operationId: "op-final",
  providerId: "fixture-provider",
  operations: [
    {
      inputTokens: 3,
      outputTokens: 4,
      cacheReadTokens: 5,
      totalTokens: 12,
      operationId: "op-final",
      providerId: "fixture-provider",
    },
  ],
};
export const FACTS_USAGE_NESTED = {
  inputTokens: 9,
  outputTokens: 1,
  totalTokens: 10,
  operationId: "op-nested",
  operations: [
    { inputTokens: 9, outputTokens: 1, totalTokens: 10, operationId: "op-nested" },
  ],
};
export const FACTS_USAGE_USER = {
  inputTokens: 21,
  outputTokens: 2,
  totalTokens: 23,
  operationId: "op-user-row",
  operations: [
    { inputTokens: 21, outputTokens: 2, totalTokens: 23, operationId: "op-user-row" },
  ],
};

const FACTS_FILLER_COUNT = 502;
const FACTS_DESIGNATED_OMISSIBLE = [
  "f-c-blank",
  "f-c-think",
  "f-c-tool",
  "f-c-steer",
  "f-c-usage-1",
  "f-c-usage-zero",
  "f-c-usage-2",
  "f-c-userusage",
];

/**
 * Hand-pinned expectation for the structural fixture, written from the
 * fixture layout (not derived from any wire answer). The scenario
 * asserts the oracle fold and the real Host answer both match this.
 */
export const FACTS_STRUCTURAL_EXPECTED = {
  retainedIds: [
    "f-root",
    "f-task-main",
    "f-c-attach",
    "f-c-steeredflag",
    "f-task-nested",
    "f-n-2",
    "f-task-legacy",
    "f-task-dup-1",
    "f-dup-child",
    "f-task-dup-2",
    "f-orphan",
    "f-tail",
  ],
  omittedIds: [
    ...FACTS_DESIGNATED_OMISSIBLE,
    ...Array.from({ length: FACTS_FILLER_COUNT }, (_, index) => `f-c-fill-${index}`),
    "f-n-1",
    "f-l-1",
    "f-l-2",
  ],
  factsByTaskId: {
    "f-task-main": {
      firstAgentName: "worker-a",
      hasRunFacts: true,
      hasAnswer: true,
      latestUsage: FACTS_USAGE_FINAL,
    },
    "f-task-nested": {
      firstAgentName: "nester",
      hasRunFacts: true,
      hasAnswer: true,
      latestUsage: FACTS_USAGE_NESTED,
    },
    "f-task-legacy": {
      firstAgentName: "legacy-agent",
      hasRunFacts: true,
      hasAnswer: false,
    },
  },
  tasksWithoutFacts: ["f-task-dup-1", "f-task-dup-2"],
  physicalRows: 525,
};

export const FACTS_SCALE_COUNTS = [100, 1000, 10000];
export const scaleSessionId = (childCount) => `childfacts-scale-${childCount}`;
export const scaleCallId = (childCount) => `call-scale-${childCount}`;
/**
 * Message-id namespace for one scale session. Every fixture session is
 * imported into the same Host DB, where `messages.id` is UNIQUE across
 * sessions, so scale row ids are prefixed by their session seed
 * (`s100-…`, `s1000-…`, `s10000-…`) instead of sharing bare `s-…` ids.
 * Call ids are only session-scoped and stay as `scaleCallId(childCount)`.
 */
export const scalePrefix = (childCount) => `s${childCount}`;

function tsAt(index) {
  return new Date(Date.UTC(2026, 9, 18, 0, 0, 0) + index * 1000).toISOString();
}

function row(id, role, content, extra = {}) {
  return { id, role, content, createdAt: tsAt(2), status: "complete", ...extra };
}

function taskRow(id, callId, delegationId, extra = {}) {
  return row(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: { agent: "explorer", description: "Trace", task: "Trace the cache." },
    toolResult: {
      details: {
        ...(delegationId ? { delegationId } : {}),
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
    ...extra,
  });
}

function childRow(id, content, callId, extra = {}) {
  return row(id, "assistant", content, { parentToolCallId: callId, ...extra });
}

/** Structural session: one main chain, a nested Task, a handle-less legacy
 * Task, a duplicated call id, an orphan, and unsupported child shapes. */
export function structuralFactsMessages() {
  const rows = [];
  rows.push(row("f-root", "user", "Root prompt for the facts fixture."));
  rows.push(taskRow("f-task-main", FACTS_CALL_MAIN, FACTS_DELEGATION_MAIN));
  rows.push(
    childRow("f-c-blank", "   ", FACTS_CALL_MAIN, {
      thinking: "   ",
      agentName: "   ",
    }),
  );
  rows.push(
    childRow("f-c-think", "", FACTS_CALL_MAIN, {
      thinking: "thinking only",
      agentName: "worker-a",
    }),
  );
  rows.push(
    row("f-c-tool", "tool", "read ok", {
      parentToolCallId: FACTS_CALL_MAIN,
      agentName: "worker-a",
      toolName: "Read",
      toolCallId: "f-read-1",
      toolStatus: "success",
      toolArgs: { path: "src/file.rs" },
      toolResult: { content: "tool body" },
    }),
  );
  rows.push(
    row("f-c-steer", "user", "steering prompt", {
      parentToolCallId: FACTS_CALL_MAIN,
      agentName: "worker-a",
    }),
  );
  rows.push(
    childRow("f-c-usage-1", "answer one", FACTS_CALL_MAIN, {
      agentName: "worker-b",
      usage: FACTS_USAGE_OP1,
    }),
  );
  rows.push(
    childRow("f-c-usage-zero", "answer zero", FACTS_CALL_MAIN, {
      agentName: "worker-b",
      usage: FACTS_USAGE_ZERO,
    }),
  );
  rows.push(
    childRow("f-c-usage-2", "answer two", FACTS_CALL_MAIN, {
      agentName: "worker-b",
      usage: FACTS_USAGE_FINAL,
    }),
  );
  rows.push(
    row("f-c-userusage", "user", "user with usage", {
      parentToolCallId: FACTS_CALL_MAIN,
      agentName: "worker-b",
      usage: FACTS_USAGE_USER,
    }),
  );
  rows.push(
    childRow("f-c-attach", "with attachment", FACTS_CALL_MAIN, {
      agentName: "worker-b",
      attachments: [{ kind: "file", name: "a.txt", ref: "fixture/a.txt" }],
    }),
  );
  rows.push(
    row("f-c-steeredflag", "user", "flagged steering", {
      parentToolCallId: FACTS_CALL_MAIN,
      steering: true,
    }),
  );
  for (let index = 0; index < FACTS_FILLER_COUNT; index += 1) {
    rows.push(
      childRow(
        `f-c-fill-${index}`,
        index === 250 ? `filler 250 ${FACTS_ROUNDTRIP_TOKEN} body` : `filler ${index}`,
        FACTS_CALL_MAIN,
        { agentName: "worker-b" },
      ),
    );
  }
  rows.push(
    taskRow("f-task-nested", "call-nested", "delegation-nested", {
      parentToolCallId: FACTS_CALL_MAIN,
    }),
  );
  rows.push(
    childRow("f-n-1", "nested answer", "call-nested", {
      agentName: "nester",
      usage: FACTS_USAGE_NESTED,
    }),
  );
  rows.push(
    childRow("f-n-2", "nested lineage row", "call-nested", {
      agentName: "nester",
      nestedParentToolCallId: FACTS_CALL_MAIN,
    }),
  );
  rows.push(
    row("f-task-legacy", "tool", "", {
      toolName: "subagent",
      toolCallId: "call-legacy",
      toolStatus: "success",
      toolArgs: { agent: "legacy" },
      toolResult: { details: { status: "completed", result: "legacy report" } },
    }),
  );
  rows.push(
    childRow("f-l-1", "", "call-legacy", { thinking: "legacy thinking" }),
  );
  rows.push(
    row("f-l-2", "tool", "legacy read", {
      parentToolCallId: "call-legacy",
      agentName: "legacy-agent",
      toolName: "Read",
      toolCallId: "f-read-legacy",
      toolStatus: "success",
      toolResult: { content: "legacy tool body" },
    }),
  );
  rows.push(taskRow("f-task-dup-1", "call-dup", "delegation-dup-a"));
  rows.push(
    childRow("f-dup-child", "ambiguous child", "call-dup", {
      agentName: "dup-agent",
    }),
  );
  rows.push(taskRow("f-task-dup-2", "call-dup", "delegation-dup-b"));
  rows.push(
    childRow("f-orphan", "orphan row", "call-missing", { agentName: "orphan-agent" }),
  );
  rows.push(row("f-tail", "user", "tail prompt"));
  return rows;
}

/** Scale session: 3 counted top-level rows + `childCount` plain children.
 * Every message id is namespaced by `scalePrefix(childCount)` so sessions
 * imported into the same DB never collide on `messages.id`. */
export function scaleFactsMessages(childCount) {
  const callId = scaleCallId(childCount);
  const prefix = scalePrefix(childCount);
  const rows = [
    row(`${prefix}-root`, "user", "scale root"),
    taskRow(`${prefix}-task`, callId, `delegation-scale-${childCount}`),
  ];
  for (let index = 0; index < childCount; index += 1) {
    if (index % 2 === 0) {
      rows.push(
        childRow(`${prefix}-child-${index}`, `scale child ${index}`, callId, {
          agentName: "scaler",
          ...(index === childCount - 1 || index === childCount - 2
            ? {
                usage: {
                  inputTokens: index + 1,
                  outputTokens: 2,
                  totalTokens: index + 3,
                  operationId: `op-scale-${index}`,
                  operations: [
                    {
                      inputTokens: index + 1,
                      outputTokens: 2,
                      totalTokens: index + 3,
                      operationId: `op-scale-${index}`,
                    },
                  ],
                },
              }
            : {}),
        }),
      );
    } else {
      rows.push(
        row(`${prefix}-child-${index}`, "tool", "read ok", {
          parentToolCallId: callId,
          agentName: "scaler",
          toolName: "Read",
          toolCallId: `${prefix}-read-${index}`,
          toolStatus: "success",
          toolArgs: { path: `src/file-${index}.rs` },
          toolResult: { content: "x".repeat(64) },
        }),
      );
    }
  }
  rows.push(row(`${prefix}-tail`, "user", "scale tail"));
  return rows;
}

// ---------------------------------------------------------------------------
// Independent oracle fold over a full (unprojected) page.
// ---------------------------------------------------------------------------

function present(value) {
  return value !== undefined && value !== null;
}

function hasContent(message) {
  return typeof message.content === "string" && message.content.trim().length > 0;
}

function hasThinking(message) {
  return typeof message.thinking === "string" && message.thinking.trim().length > 0;
}

function positiveCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function contextOccupancy(usage) {
  const occupancy =
    positiveCount(usage.inputTokens) +
    positiveCount(usage.outputTokens) +
    positiveCount(usage.cacheReadTokens) +
    positiveCount(usage.cacheWriteTokens);
  if (occupancy > 0) return occupancy;
  const reportedTotal = positiveCount(usage.totalTokens);
  if (reportedTotal > 0) return reportedTotal;
  return positiveCount(usage.inputTokens) + positiveCount(usage.outputTokens);
}

function isDelegationStartName(toolName) {
  if (typeof toolName !== "string") return false;
  const bare = toolName.split(".").pop() ?? "";
  const normalized = bare.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return normalized === "task" || normalized === "subagent";
}

function structuredDelegationId(message) {
  const details = message.toolResult?.details;
  const id = details?.delegationId;
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

function isOmissibleChildShape(message) {
  if (
    present(message.attachments) ||
    present(message.command) ||
    present(message.skillMentions) ||
    present(message.sessionMessage) ||
    present(message.voiceOrigin) ||
    present(message.steering) ||
    present(message.hostedSearch) ||
    present(message.modelSystem) ||
    message.status === "streaming"
  ) {
    return false;
  }
  if (message.role === "assistant") {
    return (
      !present(message.toolCallId) && !present(message.toolArgs) && !present(message.toolResult)
    );
  }
  if (message.role === "tool") {
    return typeof message.toolName === "string" && message.toolName.trim().length > 0;
  }
  return message.role === "user";
}

function rowHasRunFacts(message) {
  if (message.role === "tool") return true;
  if (message.role === "user") return hasContent(message) || present(message.error);
  return hasThinking(message) || hasContent(message) || present(message.error);
}

function rowHasAnswer(message) {
  if (message.role === "tool" || message.role === "user") return false;
  return hasContent(message) || present(message.error);
}

function isValidChildAssistant(message) {
  return (
    message.role === "assistant" &&
    present(message.usage) &&
    contextOccupancy(message.usage) > 0
  );
}

/**
 * Fold one full page into the facts the Host must attach per retained
 * Task call, plus the retained/omitted id lists in page order.
 * Returns `{ retainedIds, omittedIds, factsByCallId, taskCallById }`.
 */
export function expectedChildRunFacts(messages) {
  const taskRowCountByCall = new Map();
  const taskPositions = [];
  messages.forEach((message, position) => {
    if (message.role !== "tool" || present(message.childPayloadSummary)) return;
    if (!isDelegationStartName(message.toolName)) return;
    const callId = message.toolCallId;
    if (typeof callId !== "string" || callId.trim().length === 0) return;
    taskRowCountByCall.set(callId, (taskRowCountByCall.get(callId) ?? 0) + 1);
    taskPositions.push(position);
  });
  const qualifiedCalls = new Set(
    [...taskRowCountByCall.entries()].filter(([, count]) => count === 1).map(([callId]) => callId),
  );
  const nestedTaskCalls = new Set(
    taskPositions
      .filter((position) => present(messages[position].nestedParentToolCallId))
      .map((position) => messages[position].toolCallId),
  );

  const factsByCallId = new Map();
  const omitted = new Set();
  const taskCallById = new Map();
  for (const message of messages) {
    if (
      message.role === "tool" &&
      isDelegationStartName(message.toolName) &&
      typeof message.toolCallId === "string" &&
      message.toolCallId.trim().length > 0
    ) {
      taskCallById.set(message.id, message.toolCallId);
    }
    if (present(message.childPayloadSummary) || present(message.nestedParentToolCallId)) {
      continue;
    }
    const parentCallId = message.parentToolCallId;
    if (typeof parentCallId !== "string" || parentCallId.length === 0) continue;
    if (!qualifiedCalls.has(parentCallId) || nestedTaskCalls.has(parentCallId)) continue;
    if (message.role === "tool") {
      if (isDelegationStartName(message.toolName) || structuredDelegationId(message)) {
        continue;
      }
    }
    if (!isOmissibleChildShape(message)) continue;

    let facts = factsByCallId.get(parentCallId);
    if (!facts) {
      facts = { hasRunFacts: false, hasAnswer: false };
      factsByCallId.set(parentCallId, facts);
    }
    if (
      facts.firstAgentName === undefined &&
      typeof message.agentName === "string" &&
      message.agentName.trim().length > 0
    ) {
      facts.firstAgentName = message.agentName;
    }
    if (rowHasRunFacts(message)) facts.hasRunFacts = true;
    if (rowHasAnswer(message)) facts.hasAnswer = true;
    if (isValidChildAssistant(message)) {
      facts.latestUsage = structuredClone(message.usage);
    }
    omitted.add(message.id);
  }

  // Emit facts with absent optional fields omitted, matching the wire
  // shape (`firstAgentName` / `latestUsage` absent when never set).
  const factsOut = {};
  for (const [callId, facts] of factsByCallId) {
    const out = {};
    if (facts.firstAgentName !== undefined) out.firstAgentName = facts.firstAgentName;
    out.hasRunFacts = facts.hasRunFacts;
    out.hasAnswer = facts.hasAnswer;
    if (facts.latestUsage !== undefined) out.latestUsage = facts.latestUsage;
    factsOut[callId] = out;
  }
  return {
    retainedIds: messages.filter((message) => !omitted.has(message.id)).map((m) => m.id),
    omittedIds: messages.filter((message) => omitted.has(message.id)).map((m) => m.id),
    factsByCallId: factsOut,
    taskCallById: Object.fromEntries(taskCallById),
  };
}
