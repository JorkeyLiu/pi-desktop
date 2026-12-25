/**
 * Heavy-session fixture: one long main conversation with `dispatches`
 * delegation chains (3 Task segments + 3 child rows + 1 TaskWait each,
 * mirroring transcript-event-fixture.ts) plus a streaming tail row, and
 * `cachedTabs` retained subagent-history entries for the first chains.
 *
 * Memory honesty: history content is built ONCE. Cached-tab entries
 * reference the same row objects that already live in `messages` (no string
 * copies), so the fixture never holds several copies of the same bytes.
 * Measured sizes are reported by `measureFixture` — JSON bytes are computed
 * per row with TextEncoder and summed, not estimated from the config.
 */
import type { SessionSummary, UiMessage } from "@pi-desktop/shared";
import type { SubagentHistoryBuckets, SubagentHistoryEntry } from "../../apps/desktop/src/lib/subagent-history";

export const AT = "2026-09-01T00:00:00.000Z";
export const AT_MS = Date.parse(AT);

export type HeavyConfig = {
  sessionId: string;
  tailId: string;
  historyRows: number;
  dispatches: number;
  cachedTabs: number;
  bodyBytes: number;
  concurrency: number;
  seed: number;
};

export type ChainSegmentMeta = {
  callId: string;
  turns: number;
  toolCalls: number;
  contextTokens: number;
  usageTotalTokens: number;
  /** Segment-fixed delegation identity as placed on the row (mint-once). */
  delegationId: string;
  startedAt: number;
  /** Predecessor segment delegation for resumed segments (absent on seg0). */
  resumedFrom?: string;
};

export type ChainMeta = {
  root: string;
  latestCallId: string;
  latestDelegation: string;
  latestDescription: string;
  /** Latest segment's fixed startedAt, mirrored from its row. */
  latestStartedAt: number;
  /** Latest segment's predecessor delegation (absent for a single segment). */
  latestResumedFrom?: string;
  /** Chain-level title the production card renders: the earliest (segment 0)
   * description in the chain, never a later continuation's description. */
  title: string;
  /** Fixture-known per-segment metric baselines, captured from the same
   * expressions placed on the rows, so the benchmark's test reference model
   * can sum the chain the way the card displays it without consulting the
   * production fold. */
  segments: ChainSegmentMeta[];
};

export type HeavyFixture = {
  summary: SessionSummary;
  messages: UiMessage[];
  tailId: string;
  chains: ChainMeta[];
  subagentHistory: SubagentHistoryBuckets;
};

const BASE_LINE = "Synthetic history line. ";

function paddedContent(sessionId: string, index: number, bodyBytes: number): string {
  const head = `${sessionId} row ${index}. `;
  if (bodyBytes <= head.length) return head.slice(0, bodyBytes);
  const repeats = Math.ceil((bodyBytes - head.length) / BASE_LINE.length);
  return (head + BASE_LINE.repeat(repeats)).slice(0, bodyBytes);
}

function backgroundRow(sessionId: string, index: number, bodyBytes: number): UiMessage {
  return {
    id: `${sessionId}-h${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content: paddedContent(sessionId, index, bodyBytes),
    createdAt: AT,
    status: "complete",
  };
}

export function buildHeavyFixture(config: HeavyConfig): HeavyFixture {
  const { sessionId, tailId } = config;
  const messages: UiMessage[] = [];
  for (let index = 0; index < config.historyRows; index += 1) {
    messages.push(backgroundRow(sessionId, index, config.bodyBytes));
  }

  const chains: ChainMeta[] = [];
  const chainRows: UiMessage[][] = [];
  for (let chain = 0; chain < config.dispatches; chain += 1) {
    const root = `${sessionId}-del-${chain}`;
    const rows: UiMessage[] = [];
    let resume = "";
    let latestCallId = "";
    let latestDelegation = "";
    let latestDescription = "";
    let chainTitle = "";
    const segments: ChainSegmentMeta[] = [];
    for (let segment = 0; segment < 3; segment += 1) {
      const callId = `${sessionId}-task-${chain}-${segment}`;
      const delegation = segment === 0 ? root : `${root}-${segment}`;
      const description = segment === 0 ? `Chain ${chain} audit` : `Continuation ${chain}.${segment}`;
      if (segment === 0) chainTitle = description;
      const segTurns = 7 + segment;
      const segToolCalls = 9 + segment;
      const segContextTokens = 51_200 + chain;
      const segUsageTotal = 4_500 + chain;
      segments.push({
        callId,
        turns: segTurns,
        toolCalls: segToolCalls,
        contextTokens: segContextTokens,
        usageTotalTokens: segUsageTotal,
        delegationId: delegation,
        startedAt: AT_MS + chain * 1_000,
        ...(segment === 0 ? {} : { resumedFrom: resume }),
      });
      rows.push({
        id: callId,
        role: "tool",
        content: "",
        createdAt: AT,
        toolName: "Task",
        toolCallId: callId,
        toolStatus: "success",
        toolArgs: {
          agent: "explorer",
          description,
          task: "synthetic heavy-session brief",
          ...(segment === 0 ? {} : { resume }),
        },
        toolResult: {
          details: {
            delegationId: delegation,
            agent: "explorer",
            status: segment === 2 ? "running" : "completed",
            startedAt: AT_MS + chain * 1_000,
            turns: segTurns,
            toolCalls: segToolCalls,
            contextTokens: segContextTokens,
            usage: { inputTokens: 3_000, outputTokens: 1_500, totalTokens: segUsageTotal },
          },
        },
      });
      rows.push({
        id: `${callId}-child`,
        role: "assistant",
        content: "Child progress",
        createdAt: AT,
        parentToolCallId: callId,
        agentName: "explorer",
        status: "complete",
        usage: { inputTokens: 1_200, outputTokens: 400, totalTokens: 1_600 },
      });
      resume = delegation;
      latestCallId = callId;
      latestDelegation = delegation;
      latestDescription = description;
    }
    rows.push({
      id: `${sessionId}-wait-${chain}`,
      role: "tool",
      content: "",
      createdAt: AT,
      toolName: "TaskWait",
      toolCallId: `${sessionId}-wait-${chain}`,
      toolStatus: "success",
      toolArgs: {},
      toolResult: {
        details: {
          delegations: [{
            delegationId: resume,
            turns: 9,
            toolCalls: 12,
            contextTokens: 60_000 + chain,
            usage: { inputTokens: 4_000, outputTokens: 900, totalTokens: 4_900 + chain },
          }],
        },
      },
    });
    chains.push({
      root,
      latestCallId,
      latestDelegation,
      latestDescription,
      latestStartedAt: AT_MS + chain * 1_000,
      latestResumedFrom: segments[segments.length - 1]?.resumedFrom,
      title: chainTitle,
      segments,
    });
    chainRows.push(rows);
    messages.push(...rows);
  }

  messages.push({ id: tailId, role: "assistant", content: "", createdAt: AT, status: "streaming" });

  // Cached subagent-history tabs: same row objects as in `messages`.
  const subagentHistory: SubagentHistoryBuckets = {};
  if (config.cachedTabs > 0) {
    const bucket: Record<string, SubagentHistoryEntry> = {};
    for (let chain = 0; chain < config.cachedTabs; chain += 1) {
      const meta = chains[chain]!;
      const rows = chainRows[chain]!;
      const context = rows.filter((row) => row.role === "tool" && row.toolName === "Task");
      const entry: SubagentHistoryEntry = {
        sessionId,
        tabKey: meta.root,
        canonicalId: meta.root,
        aliases: [meta.root, meta.latestCallId],
        status: "ready",
        messages: rows.filter((row) => row.role === "assistant"),
        context,
        runs: [],
        messageStart: 0,
        pages: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
        livePending: [],
        finalized: true,
        refreshing: false,
        focus: null,
        scoped: true,
        touched: chain + 1,
      };
      bucket[meta.root] = entry;
    }
    subagentHistory[sessionId] = bucket;
  }

  return {
    summary: {
      id: sessionId,
      title: `Heavy session ${config.historyRows}/${config.dispatches}`,
      mode: "agent",
      permissionMode: "ask",
      thinkingLevel: "off",
      providerId: "fixture",
      modelId: "fixture",
      createdAt: AT,
      updatedAt: AT,
      messageCount: messages.length,
    },
    messages,
    tailId,
    chains,
    subagentHistory,
  };
}

/**
 * Measured fixture shape. `fixtureJsonBytes` is the wire-shaped size of the
 * main messages array (what a host read of these rows would carry); cached
 * tabs add no copied bytes because they reference these rows. Visible-data
 * counts state how many rows the transcript window actually mounts.
 */
export function measureFixture(fixture: HeavyFixture, config: HeavyConfig) {
  const encoder = new TextEncoder();
  let fixtureJsonBytes = 0;
  let contentBytes = 0;
  for (const row of fixture.messages) {
    fixtureJsonBytes += encoder.encode(JSON.stringify(row)).byteLength;
    contentBytes += encoder.encode(typeof row.content === "string" ? row.content : "").byteLength;
  }
  const cachedEntries = Object.values(fixture.subagentHistory[fixture.summary.id] ?? {});
  return {
    rows: fixture.messages.length,
    historyRows: config.historyRows,
    dispatches: config.dispatches,
    cachedTabs: cachedEntries.length,
    cachedTabRows: cachedEntries.reduce((sum, entry) => sum + entry.messages.length, 0),
    bodyBytesPerHistoryRow: config.bodyBytes,
    contentBytes,
    fixtureJsonBytes,
  };
}
