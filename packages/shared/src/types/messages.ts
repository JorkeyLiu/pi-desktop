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
 * Timing basis of a generation-throughput total. `request` is the historical
 * full-request timing: the supplier-reported output token count over the
 * complete model-request span, from invocation to response completion,
 * including the wait for the first response. It is the only basis a rate may
 * use. `stream`, `client-estimate`, and an absent basis are legacy timings
 * retained so stored rows stay readable; they never join a request rate.
 * Client-estimate totals are excluded in every revision, versioned or not.
 */
export type GenerationThroughputBasis = "request" | "stream" | "client-estimate";

/**
 * Canonical per-run generation throughput totals for one delegate run segment.
 *
 * Settled-only supplier-reported figures: `tokens` sums the provider's own
 * output counts from completed requests (reasoning included, a real provider
 * zero included), `durationMs` sums each complete request's full
 * invocation-to-completion span (including the wait for the first response;
 * tool execution and user wait between requests belong to no request span),
 * and `samples` counts the committed requests. Failed, aborted, in-flight,
 * and usage-less requests never contribute.
 *
 * Only `basis: "request"` totals with no `version` are the historical
 * figure this type folds and displays. Totals on any other basis — stream,
 * unmarked, or client-estimate in any revision — and versioned totals stay
 * stored and readable wherever they were written, but they are never mixed
 * into a request rate. Absent means the run reported no usable figure,
 * never an invented zero.
 */
export type GenerationThroughputTotals = {
  tokens: number;
  durationMs: number;
  samples: number;
  /** Present on totals that name a timing basis; absent on unmarked legacy rows. Only `request` joins a rate. */
  basis?: GenerationThroughputBasis;
  /**
   * Legacy measurement revision, present only on stored rows written by
   * earlier samplers. The request figure is unversioned: a total carrying
   * any version is retained as data but never folded or displayed.
   */
  version?: number;
};

export { addThroughputTotals, addUsage, parseGenerationThroughputTotals, withUsageIdentity } from "../message-usage.js";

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
/**
 * Shape facts kept when a delegate child row's payload is reduced for a
 * bounded main-transcript read. `hasContent`/`hasThinking` report whether the
 * full row carried answer text / reasoning; the text itself is not sent.
 * Absent means the row is a full (legacy or unreduced) projection.
 */
export type ChildPayloadSummary = {
  hasContent: boolean;
  hasThinking: boolean;
  /**
   * Line count of the original read-tool result text, preserved on a
   * projected `Read`/`Glob`/`Grep`/`BrowserPreview` child row whose result
   * body was excluded (the runtime-projection cold read): the count the
   * full row's text would contribute to the chain's read statistics
   * (`text.split("\n").length` for non-empty text, `0` for empty). Readers
   * that only need statistics use this count in place of the missing text;
   * it never substitutes for the body itself, and rows projected before
   * this field existed simply omit it. Absent on every non-read-tool row.
   */
  readResultLineCount?: number;
};

/**
 * Per-call child facts carried on a retained structural `Task` row when a
 * bounded latest main display read opts into `projectChildFacts`: the facts
 * the omitted cold child rows would have contributed, derived by the host
 * from the same page rows (canonical rules: `delegateRowHasRunFacts` and the
 * latest valid child assistant usage). Display-only — never a source for
 * persisted writes or agent context. Absent on every ordinary read.
 */
export type ChildRunFacts = {
  /** First attributed child row's agent name, in session order. */
  firstAgentName?: string;
  /** Whether any credited child row carries run facts (content/thinking/error/tool). */
  hasRunFacts: boolean;
  /** Whether any credited child assistant row carries an answer (content or error). */
  hasAnswer: boolean;
  /**
   * Latest valid child assistant usage (occupancy > 0), with all operation
   * identities preserved verbatim. Absent when no credited child assistant
   * reported usable usage.
   */
  latestUsage?: MessageUsage;
};

/**
 * Whether a row arrived as a child-run-facts display projection (a retained
 * `Task` row whose cold children were omitted for a bounded main read). Such
 * rows must never be persisted back or fed to model/mutation paths as
 * complete history.
 */
export function isChildRunFactsMessage(
  message: Pick<UiMessage, "childRunFacts">,
): boolean {
  const facts = message.childRunFacts;
  return (
    facts !== undefined &&
    facts !== null &&
    typeof facts === "object" &&
    typeof facts.hasRunFacts === "boolean" &&
    typeof facts.hasAnswer === "boolean"
  );
}

/**
 * Whether a row arrived as a reduced child payload (display-only shape facts,
 * no usable content). Such rows must never be admitted to a standalone
 * delegate history, a persisted rewrite, or an agent-facing read.
 */
export function isProjectedChildMessage(
  message: Pick<UiMessage, "childPayloadSummary">,
): boolean {
  const summary = message.childPayloadSummary;
  return (
    summary !== undefined &&
    summary !== null &&
    typeof summary === "object" &&
    typeof summary.hasContent === "boolean" &&
    typeof summary.hasThinking === "boolean"
  );
}
/** Structured transcript position: consumed-input anchor + generation-local stamp. */
export type CanonicalPosition = { anchor: number; local: number };

/** Durable assistant-response finality; see `UiMessage.responseFinality`. */
export type ResponseFinality = "non_final" | "final";

/**
 * One own-session timing-statistics row: the durable timing/usage facts of a
 * physical transcript row, without content or blocks. Served by the host's
 * `session.getStatistics` prefix read and folded in the renderer through the
 * existing session-timing folds; the host never aggregates.
 */
export type SessionTimingStatsRow = Pick<
  UiMessage,
  | "id"
  | "role"
  | "status"
  | "createdAt"
  | "responseDurationMs"
  | "providerWaitMs"
  | "modelStreamDurationMs"
  | "toolStatus"
  | "toolCompletedAt"
  | "toolDurationMs"
  | "parentToolCallId"
  | "nestedParentToolCallId"
  | "throughput"
  | "usage"
>;

/**
 * Renderer envelope for `sessionGetStatistics`. `supported: false` marks a
 * backend that cannot serve the statistics capability (remote/native, or a
 * local host predating `session.getStatistics`); the renderer then keeps its
 * legacy paged read. `rows: null` on a supported answer means the host does
 * not know the session — an error state, never a fallback signal.
 */
export type SessionGetStatisticsResult =
  | { supported: false }
  | {
      supported: true;
      rows: SessionTimingStatsRow[] | null;
      /** Whether the full physical prefix's first row began a turn segment. */
      startsWithBoundary: boolean;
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
   * Causal anchor of a generated row: the `announceOrder` raw stamp of the
   * consumed user input its generation answered (for a child generation, the
   * stamp of the `tool:<parentToolCallId>` Task row). Present only on rows a
   * generation produced; absent on user input rows (their own stamp is the
   * anchor) and on all legacy rows, whose historical attribution is never
   * guessed. Write-once like `announceOrder`.
   */
  contextAnchor?: number;
  /**
   * Host-served structured position of this row: `(anchor, local)` where
   * anchor is `contextAnchor ?? announceOrder` for stamped rows, or the
   * legacy effective coordinate for rows without a stamp, and local is the
   * row's own stamp (0 for legacy/user rows). Served on every row of a
   * canonical host read; absent on live rows, which derive the same tuple
   * from `contextAnchor`/`announceOrder`. Display ordering only — never
   * persisted back.
   */
  canonicalPosition?: CanonicalPosition;
  /**
   * Host-served comparable canonical coordinate (stored announceOrder when
   * >0 — remapped by the host's per-run effective-coord rule on a mixed
   * legacy/stamped line — else first-occurrence physical index+1). Kept for
   * older clients only; new ordering reads `canonicalPosition`.
   */
  canonicalCoord?: number;
  createdAt: string;
  /**
   * Durable assistant-response finality. Every assistant row persisted by a
   * writer that knows this field is born `non_final`; only a positive
   * settlement at the real end of execution promotes that same row to
   * `final`. Absent means the row predates the field (legacy) and must never
   * be upgraded implicitly — absence is distinct from both explicit states.
   * The provider stop reason is not persisted on the row: promotion already
   * encodes the eligibility outcome, and the frame in the agent transcript
   * keeps the pi `stopReason` natively.
   */
  responseFinality?: ResponseFinality;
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
   * turn: supplier-reported output over the complete model-request span,
   * from invocation to response completion, including the wait for the
   * first response. Parent rows carry one sample each; the session average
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
   * Provider-issued id of this tool call, when the trusted Runtime reported
   * one on the internal `tool_end` event. Verbatim and top-level only: a
   * persistence identity aid for rows whose execution `toolCallId` collides
   * across subagent boundaries — never an execution identity (that stays
   * `toolCallId` / the row `id` / the parent chain), never read from the tool
   * result, `details`, or text, and never model-visible body content. Absent
   * when the provider issued no id or the row predates the field.
   */
  providerToolCallId?: string;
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
   * Present only when this delegate child row's payload was reduced for a
   * bounded main read opted into with `projectChildPayloads`: the row keeps
   * its structural and narrow semantic facts plus this shape summary, and
   * carries no usable content/thinking text. Display-only — never a source
   * for standalone history, persisted writes, or agent context. Absent on
   * every full/legacy projection.
   */
  childPayloadSummary?: ChildPayloadSummary;
  /**
   * Present only on a retained structural `Task` row of a bounded latest
   * main read opted into with `projectChildFacts`: per-call facts derived
   * from the cold child rows that read omitted. Display-only — never a
   * source for standalone history, persisted writes, or agent context.
   * Absent on every ordinary read.
   */
  childRunFacts?: ChildRunFacts;
  /**
   * Bounded-latest cross-page chain title fact, present only on a retained
   * eligible `Task` row of a bounded latest main (or legacy bounded
   * latest) read: the earliest non-empty normalized `description` over
   * the call's directed resume-reachable chain, derived by the host so a
   * resume retained on the page keeps its root's title when the root row
   * itself is off-page. Read-only projection — never persisted, never a
   * source for agent context. Absent on every other read and whenever
   * no unambiguous chain title is derivable; absence falls back to the
   * renderer's own full-read derivation.
   */
  chainDescription?: string;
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
