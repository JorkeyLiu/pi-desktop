import type { AppError } from "../errors.js";
/** Shared public types grouped by the owning application domain. */
import type { SessionMessageOrigin } from "../session-collaboration.js";
import type { PlanHistoryEntry } from "./plans.js";

export type UiMessageRole = "user" | "assistant" | "system" | "tool";

/**
 * Block-level thinking phase of one assistant message. `streaming` means a
 * thinking block is still open; `complete` means every observed thinking block
 * closed (or the stream terminated). Absent on rows that never carried the
 * phase — history and legacy frames.
 */
export type ThinkingStatus = "streaming" | "complete";

/** Minimal provenance for an accepted Live Voice work input. */
export type VoiceOrigin = {
  callId: string;
  operationId: string;
};

export type MessageUsageCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type UsageProvenance = {
  /** Identifies one physical request, not a tool, artifact, or logical retry group. */
  operationId?: string;
  usageOrigin?: "pi" | "legacy";
  costStatus?: "reported" | "estimated" | "unknown";
  /** Physical billing binding, not a virtual model alias. */
  providerId?: string;
  modelId?: string;
};

export type MessageUsage = UsageProvenance & {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens: number;
  cost?: MessageUsageCost;
  aggregation?: "operation" | "aggregate";
  /** Atomic records included in this rollup; never recursively nested. */
  operations?: UsageOperation[];
};

export type UsageOperation = Omit<MessageUsage, "operations" | "aggregation"> & {
  operationId: string;
};
/**
 * Timing basis of a generation-throughput total. `client-estimate` measures
 * the content this client actually received (first-to-last content arrival)
 * against a local token estimate, and is the only basis a rate may use.
 * `stream`, `request`, and an absent basis are legacy timings retained so
 * stored rows stay readable; they are never mixed into a client-estimate rate.
 */
export type GenerationThroughputBasis = "request" | "stream" | "client-estimate";

/**
 * Measurement revision of a client-estimate sample. `3` measures one window
 * per content block: a block's own first arrival is its baseline, and the
 * response duration is the union of the valid blocks' windows, so a
 * cross-block pair of singleton arrivals can no longer form a phantom window.
 *
 * Revision `2` counted only content deltas but still measured one
 * first-to-last window across the whole response, so a first delta in one
 * block contributed to the increment of another. Revision 1 (unversioned)
 * predates the tool-call snapshot correction. Both older revisions are
 * indistinguishable from their invalid samples by their stored fields, so
 * they stay stored and readable but are never folded into a rate. Absent
 * means a pre-correction row.
 */
export const GENERATION_THROUGHPUT_VERSION = 3;
export type GenerationThroughputVersion = typeof GENERATION_THROUGHPUT_VERSION;

/**
 * Canonical per-run generation throughput totals for one delegate run segment.
 *
 * Settled-only client-observed estimates: `tokens` sums local estimates of
 * the generated content received after each content block's own first
 * arrival, `durationMs` sums each request's union of valid block windows
 * (overlaps once, gaps never), and `samples` counts the committed requests.
 * Provider usage never feeds these figures. Failed, aborted, in-flight, and
 * requests without a valid block window never contribute.
 * `basis: "client-estimate"` discriminates this timing from legacy `stream`,
 * `request`, and unmarked samples, which are retained but never mixed into a
 * rate. `version` discriminates the current per-block counting from earlier
 * client-estimate revisions. Absent means the run reported no usable figure,
 * never an invented zero.
 */
export type GenerationThroughputTotals = {
  tokens: number;
  durationMs: number;
  samples: number;
  /** Present only on client-estimate samples; legacy rows keep their own. */
  basis?: GenerationThroughputBasis;
  /** Present only on corrected samples; pre-correction rows keep none. */
  version?: GenerationThroughputVersion;
};

export { addThroughputTotals, addUsage, withUsageIdentity } from "../message-usage.js";

export type MessageAttachment = {
  kind: "image" | "file" | "session";
  name: string;
  /** Workspace-relative path, session-scratch absolute path, or a session id. */
  ref: string;
  mimeType?: string;
  size?: number;
  /**
   * Bounded excerpt of a referenced conversation, written by Electron main when
   * the prompt carries a `pi-desktop://session/<id>` link. The model reads it
   * with the user's message; other attachment kinds never carry it.
   */
  text?: string;
  /**
   * The `@path` text this attachment occupies inside the message content, when
   * the user placed it between words. The transcript renders the attachment at
   * that position instead of appending it after the text; absent means the
   * attachment follows the body (a formatted, expanded, or legacy message).
   */
  inlinePath?: string;
  /** Sidecar-only hydrated image data; never persisted or sent by the host. */
  data?: string;
};

/** Whether an attachment is a renderer-resolvable file or image reference. */
export function isRenderableAttachment(
  attachment: MessageAttachment,
): attachment is MessageAttachment & { kind: "image" | "file" } {
  return attachment.kind !== "session";
}

/** Estimated context footprint for one tool call and its returned result. */
export type ToolTokenUsage = {
  argumentTokens: number;
  resultTokens: number;
  totalTokens: number;
  estimated: true;
};

export type UiMessage = {
  id: string;
  role: UiMessageRole;
  content: string;
  /** Internal model instructions/tool declarations; never a visible chat row. */
  modelSystem?: {
    version: 1;
    /** The following user input can have been persisted before runtime admission. */
    beforeMessageId?: string;
    afterMessageId?: string;
    /** Opaque JSON preserves section and schema key order across Host storage. */
    messageJson: string;
  };
  /** Authenticated agent-to-agent provenance; never inferred from message text. */
  sessionMessage?: SessionMessageOrigin;
  /** Present only on the durable user row created by a Live Voice operation. */
  voiceOrigin?: VoiceOrigin;
  /** Files or images associated with a user turn, kept separate from text. */
  attachments?: MessageAttachment[];
  /** Accepted input to an existing turn; Stop must preserve it after reload. */
  steering?: boolean;
  /** Model reasoning kept separate from the answer text. */
  thinking?: string;
  /** Verbatim provider replay metadata from the captured thinking block. */
  thinkingSignature?: string;
  /** Opaque/encrypted reasoning marker from the captured thinking block. */
  thinkingRedacted?: boolean;
  /**
   * Block-level thinking phase for one assistant message, independent of the
   * message-level `status` (which stays `streaming` through thinking, tools,
   * and text alike). The runtime sets `streaming` on `thinking_start` and
   * `complete` on the matching `thinking_end` or at the terminal boundary
   * when the end frame never arrives. The renderer stops the thinking
   * indicator on an explicit `complete`, never on later transcript activity.
   * Transient only: the host ignores it on ingress and never persists it, so
   * restored history carries no phase and uses the documented status fallback.
   */
  thinkingStatus?: ThinkingStatus;
  /**
   * Durable first-announcement coordinate, assigned once for this row by the
   * session's owning agent process. Absent on legacy rows and on rows whose
   * writer predates announcement ordering.
   */
  announceOrder?: number;
  /**
   * Host-served comparable canonical coordinate (stored announceOrder when
   * >0 — remapped by the host's per-run effective-coord rule on a mixed
   * legacy/stamped line — else first-occurrence physical index+1). Absent
   * when the builder has no physical index; renderer falls back to
   * announceOrder, then anchor logic.
   */
  canonicalCoord?: number;
  createdAt: string;
  status?: "streaming" | "complete" | "error" | "aborted";
  /** Provider/model that produced this assistant turn, when known. */
  modelId?: string;
  providerId?: string;
  /** Token usage for the assistant turn, when the provider reported it. */
  usage?: MessageUsage;
  /** Elapsed assistant response duration used to calculate output throughput. */
  responseDurationMs?: number;
  /** Client-observed wait from issuing the model request to its first response event. */
  providerWaitMs?: number;
  /** Time spent streaming the model's thinking and answer after the first response event. */
  modelStreamDurationMs?: number;
  /** Output tokens used only for throughput when a stopped stream has no final usage. */
  responseOutputTokens?: number;
  /**
   * Settled-only generation throughput sample for one completed assistant
   * turn: exact provider output over the first-nonempty-generated-content to
   * settled-end span. Parent rows carry one sample each; the session average
   * folds them. Absent on legacy rows, failed/aborted turns, and turns with
   * no usable figure — never an invented zero.
   */
  throughput?: GenerationThroughputTotals;
  /** Structured failure attached to the assistant turn that failed. */
  error?: AppError;
  /** Stable regenerate-family key shared across rewritten user prompts. */
  revisionRootId?: string;
  /** Total regenerate variants for this user root turn. */
  revisionCount?: number;
  /** 1-based active variant index for this user root turn. */
  activeRevision?: number;
  /**
   * Original text for an expanded slash template or explicit Skill invocation;
   * `content` holds the expanded text the model sees (D123, ADR 0219).
   */
  command?: string;
  /** Validated Skill tokens in `command`, using UTF-16 offsets. */
  skillMentions?: Array<{ start: number; end: number; id: string }>;
  toolName?: string;
  toolCallId?: string;
  /**
   * `preparing` covers the stretch from the moment the model has named the
   * call until it actually executes: nothing has run, so the row carries no
   * arguments or result yet and is never persisted in that state.
   */
  toolStatus?: "preparing" | "running" | "success" | "error" | "denied";
  /**
   * Renderer projection on a `preparing` row: the model finished writing this
   * call's arguments but execution has not started. The row stays visible at
   * its position and stops its preparing pulse; it still states no execution
   * outcome. Cleared when the call starts, and never persisted.
   */
  toolArgsComplete?: boolean;
  toolArgs?: unknown;
  toolResult?: unknown;
  /** Renderer projection; never written back into canonical model evidence. */
  planHistory?: PlanHistoryEntry;
  /** Estimated tokens occupied by this tool call and its result. */
  toolUsage?: ToolTokenUsage;
  toolCompletedAt?: string;
  toolDurationMs?: number;
  isError?: boolean;
  /**
   * Set on rows produced inside a subagent: the `Task` tool call that spawned
   * the delegate. Two consequences (ADR 0062): the transcript nests these rows
   * under that call, and the parent model never sees them — only the `Task`
   * report enters its context.
   */
  parentToolCallId?: string;
  /** Immediate tool-call parent, independent of the owning Task/subagent. */
  nestedParentToolCallId?: string;
  /** Definition name of the subagent that produced this row. */
  agentName?: string;
  /**
   * Provider-hosted web search activity for this assistant turn, extracted
   * from the vendor stream by the pi-ai adapters. Present only when the
   * model binding opted into native web search and the provider actually
   * searched.
   */
  hostedSearch?: HostedSearch;
};

/**
 * Normalized provider-hosted web search activity for one assistant message.
 * One message can run several search rounds server-side; each round is one
 * provider call (`server_tool_use` pair / `web_search_call` item) and renders
 * as its own transcript row.
 */
export type HostedSearch = {
  /** Aggregate of `rounds`: failed if any round failed, else searching while
   * any round is still in flight. */
  status: "searching" | "completed" | "failed";
  rounds: HostedSearchRound[];
  /**
   * Raw pi-ai hostedSearch content parts, in original block order. Display
   * uses `rounds`; convertMessages replay after a restart uses this. Absent
   * on transcripts written before the field existed — those rows still
   * render, but later turns cannot ground on the old search.
   */
  replay?: HostedSearchReplayBlock[];
};

/** One adapter-captured search block, stripped of streaming scratch. */
export type HostedSearchReplayBlock = {
  type: "hostedSearch";
  phase: string;
  blockId?: string;
  name?: string;
  input?: unknown;
  status?: string;
  isError?: boolean;
  wire?: unknown;
};

/** One provider search round, in the order the provider issued it. */
export type HostedSearchRound = {
  /** Stable key within the message: the provider block/item id when known. */
  id: string;
  status: "searching" | "completed" | "failed";
  /**
   * What the provider did this round. Responses `web_search_call` actions map
   * `search`/`open_page`/`find_in_page` onto these; an Anthropic
   * `web_fetch` server tool use is an `openPage`. Absent means a plain search.
   */
  kind?: "search" | "openPage" | "findInPage";
  /** The search query (or the in-page pattern for `findInPage`). */
  query?: string;
  /** The page a round opened, for `openPage`/`findInPage`. */
  url?: string;
  sources: HostedSearchSource[];
};

export type HostedSearchSource = {
  url: string;
  title?: string;
};

/** Terminal outcome of one background subagent run. TaskStop adds its own
 * `stopped` projection at the delegation registry layer. */
export type SubagentRunStatus =
  | "completed"
  | "failed"
  | "aborted"
  | "timed_out";

/** Maximum number of Unicode code points accepted for a user-defined title. */
export const MAX_SESSION_TITLE_LENGTH = 80;
