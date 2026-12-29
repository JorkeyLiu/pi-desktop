/** Shared public types grouped by the owning application domain. */

import type { DelegationHandoffActivityTiming } from "../handoff-activity.js";
import type { AgentId, Mode } from "./common.js";
import type { CanonicalPosition, UiMessage } from "./messages.js";
import type { ModelSelectionSource, SessionThinkingLevel, ThinkingLevel } from "./models.js";
import type { PermissionMode } from "./permissions.js";
import type { PlanHistoryEntry } from "./plans.js";
import type { RemoteWorkspace } from "./workspace.js";
import type { SessionWorktreeSummary } from "./worktree.js";
/**
 * Which part of a session transcript one bounded read selects.
 *
 * - `main`: the session's own top-level records. Delegate child rows stay out
 *   of the page budget, so a long delegation chain cannot displace the
 *   conversation the reader is browsing.
 * - `delegation`: the child records of every connected `Task` call of one
 *   chain, addressed by a `delegationId` or by one of its older call ids, plus
 *   an `id` that names the canonical chain when the backend can resolve it.
 *
 * A read without a scope keeps the legacy meaning: the whole physical
 * transcript, delegate rows included.
 */
export type SessionHistoryScope =
  | { kind: "main" }
  | { kind: "delegation"; id: string };

/** Bounded history read request, shared by every transport. */
export type SessionHistoryReadOptions = {
  /** Center a bounded read on this stable ID and retain its original text. */
  messageAround?: string;
  /** Return the newest page ending before this zero-based message offset. */
  messageBefore?: number;
  /** Maximum number of records in the returned page. */
  messageLimit?: number;
  /** Maximum characters per displayed message/value field. */
  contentLimit?: number;
  /**
   * Request canonical announcement ordering for bounded scoped reads.
   * Legacy hosts ignore the field; do not send it on remote/native reads.
   */
  announceOrder?: boolean;
  /** Absent leaves the legacy full/physical read unchanged. */
  historyScope?: SessionHistoryScope;
  /**
   * Ask the local host to reduce the payloads of delegate child rows that a
   * bounded latest main page returns inside its span: each reduced row keeps
   * its structural/narrow facts and a `childPayloadSummary` shape tag, and
   * carries no usable content. Only the literal `true` on a bounded latest
   * main read (no `messageBefore`/`messageAround`/`announceOrder`) is
   * forwarded by the local host path; every other transport or shape drops
   * it and keeps the full projection. See `projectChildPayloadsForRead`.
   */
  projectChildPayloads?: true;
  /**
   * Ask the local host to omit the cold delegate child rows that a bounded
   * latest main page would otherwise carry inside its span, attaching the
   * per-call facts those rows contribute (`ChildRunFacts`) to each retained
   * structural `Task` row instead. Only the literal `true` on a bounded
   * latest main read (no `messageBefore`/`messageAround`/`announceOrder`) is
   * eligible; every other transport or shape drops it and keeps the legacy
   * answer. The host signals an applied projection with
   * `SessionDetail.mainDisplayProjection`; absence after an opted-in read
   * means an older host answered with the legacy full span. See
   * `projectChildFactsForRead`.
   */
  projectChildFacts?: true;
  /**
   * Ask the local host for the runtime cold-start projection on the
   * ordinary unbounded, unscoped `session.get` read: parent rows and child
   * non-tool rows (plus structural child `Task`/`TaskWait`) are returned
   * in full, while other delegate child tool rows keep their row shells
   * and narrow facts (read-tool targets and `readResultLineCount`) with
   * their expensive result bodies excluded and a `childPayloadSummary`
   * marking each stripped row. Only the sidecar cold-start load sends
   * this; every scoped, bounded, windowed, or content-limited shape drops
   * it and keeps the legacy full answer. See `runtimeProjectionForRead`.
   */
  runtimeProjection?: boolean;
  /**
   * Opt into the independent delegation-run projection on a read that
   * already carries one of the two supported companions: the literal `true`
   * with `runtimeProjection: true` (the sidecar cold boot) or with
   * `projectChildFacts: true` (the bounded latest main display read). On
   * either shape the host keeps only main rows, structural `Task`/`TaskWait`
   * rows (nested included), and the recovery-critical child rows (among
   * them each run's final assistant row), and omits every other delegate
   * child row — no shells. For display, the omitted rows' facts ride on the
   * retained `Task` rows in the existing `ChildRunFacts` shape. The host
   * signals the independent path with `SessionDetail.delegationRuns`;
   * absence after an opted-in read means an older host answered with the
   * legacy projection (shells on a boot read, full span on a display read).
   * Every other combination resolves to `undefined` and drops the field.
   * See `delegationRunsForRead`.
   */
  delegationRuns?: true;
};

/**
 * Physical placement of one `Task` call a scoped delegation read names as
 * context.
 *
 * Context alone says a chain exists, not that its run opening is on screen.
 * These coordinates are chain-global physical facts: a renderer decides
 * visibility by asking whether its retained contiguous window actually covers
 * `firstChildIndex` (or, for a call with no selected child yet, whether the
 * window reaches the tail past `taskIndex`). Live-only rows have no physical
 * index and are therefore never listed here.
 */
export type SessionHistoryRun = {
  /** The `Task` call that opens this run. */
  callId: string;
  /** Physical Task row carrying the call; matches a `historyContext` id. */
  taskMessageId: string;
  /** Physical index of that Task row. */
  taskIndex: number;
  /** Physical index of the run's first selected child, when it has one. */
  firstChildIndex?: number;
  /** Canonical rank of the Task row, set only on announcement-ordered reads. */
  taskRank?: number;
  /** Canonical rank of the run's first selected child, when it has one. */
  firstChildRank?: number;
};

/**
 * Which authority owns a session's transcript.
 *
 * - `desktop`: this desktop's own host-core (the default; older hosts omit the
 *   field and it is normalized to `desktop`).
 * - `pi-native`: an imported Pi CLI session, read-mostly.
 * - `remote`: a session that lives on a paired remote `pi-host` and is driven
 *   over RACP-WS. The renderer treats it exactly like a `desktop` session apart
 *   from a display badge; the local/remote split is resolved in Electron main.
 */
export type SessionSource = "desktop" | "pi-native" | "remote";

export type SessionCapabilities = {
  canPrompt: boolean;
  canStop: boolean;
  canRefresh: boolean;
  /** Absent preserves the existing local behavior. */
  canConfigureModel?: boolean;
  canAttach?: boolean;
  canSteer?: boolean;
  canEditMessages?: boolean;
  canUseLocalTools?: boolean;
  canUseTerminal?: boolean;
  canReadWorkspace?: boolean;
};

export type SessionSummary = {
  remoteWorkspace?: RemoteWorkspace;
  id: string;
  /** Transcript authority. Omitted by older hosts and normalized to `desktop`. */
  source?: SessionSource;
  /** Display-only remote identity; never a local project path. */
  remoteHostKey?: string;
  remoteHostLabel?: string;
  remoteProjectId?: string;
  remoteWorkspaceLabel?: string;
  /** Native sessions expose only safe actions in the first continuation slice. */
  capabilities?: SessionCapabilities;
  /** Stable machine-readable reason why a native session cannot be continued. */
  readOnlyReason?: string;
  title: string;
  /** Number of messages in the current canonical transcript. */
  messageCount: number;
  projectPath?: string;
  modelId?: string;
  providerId?: string;
  /**
   * Origin of the stored provider/model selection, at the same level as
   * `providerId`/`modelId`. `null`/absent/unknown means automatic resolution
   * (never read as `"user"`); only an explicit Composer choice persists
   * `"user"`. See `ModelSelectionSource`.
   */
  modelSelectionSource?: ModelSelectionSource | null;
  /** Primary Agent persona identity. Old plan/goal/chat sessions read as `agent`. */
  agentId: AgentId;
  /**
   * @deprecated Plan and Goal were removed as product concepts. Reads echo
   * the legacy value for compatibility; new code uses `agentId`.
   */
  mode: Mode;
  thinkingLevel: SessionThinkingLevel;
  /** Per-session permission mode; `inherit` follows the global default (D115). */
  permissionMode: PermissionMode;
  /** Effective capability for this session's exact provider/model pair. */
  supportsReasoning?: boolean;
  /** Effective image-input capability for this session's exact model. */
  supportsVision?: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
  /**
   * True when this session is the transcript owned by a scheduled-task run.
   * The automation owns it: the SessionList and global session search hide it,
   * and the Scheduled page is its entry point (`todos`-style automation output).
   * Older hosts omit it, so `undefined` means an ordinary conversation.
   */
  scheduledRun?: boolean;
  /**
   * Present only for an isolated session (ADR 0329): its tools run in its own
   * git worktree. Older hosts and ordinary sessions omit it.
   */
  worktree?: SessionWorktreeSummary;
  updatedAt: string;
  createdAt: string;
};

/**
 * Per-call summary of one independently shortened delegation run, sent on
 * the independent runtime response (`delegationRuns: true`) as
 * `SessionDetail.delegationRunHistory`. One entry per shortened call:
 * `childCount` is the number of DISTINCT child row ids owned directly by
 * the call (`parentToolCallId` = the call) that replay would serve, and
 * `readFiles`/`readLineCount`/`lastRowAt` carry exactly the statistics a
 * legacy shell seed would have preserved for that call (`lastRowAt` is
 * epoch milliseconds, the same unit as `DelegationView` timestamps).
 * Display-only peers such as `ChildRunFacts` never substitute for this:
 * the runtime seeds its read statistics and recovery timestamps from it
 * and validates the lazy scoped fetch against `childCount` before it may
 * clear a shortened call's pending hydration.
 */
export type DelegationRunHistorySummary = {
  /** The `Task` tool call this entry summarises. */
  callId: string;
  /** Distinct direct-child row ids owned by `callId` at boot time. */
  childCount: number;
  /** Read-only tool targets across the call's rows, first-seen order. */
  readFiles: string[];
  /** Cumulative read-tool result lines across the call's rows. */
  readLineCount: number;
  /** Latest owned row timestamp, epoch ms; absent when the call owned none. */
  lastRowAt?: number;
};

export type SessionDetail = SessionSummary & {
  messages: UiMessage[];
  /**
   * @deprecated Plan/Goal approvals were removed. Always absent on new
   * hosts; retained so older transcript payloads still parse.
   */
  planHistory?: PlanHistoryEntry[];
  /** Owning Task for a nested search target; context only, outside page cursors. */
  navigationParent?: UiMessage;
  /**
   * The scope this page was read with, echoed back by a backend that
   * implements scoped history. Absent means the backend served the legacy
   * full/physical transcript, and the reader must keep its legacy behavior.
   */
  historyScope?: SessionHistoryScope;
  /**
   * Root `Task` records that identify a delegation chain but lie outside the
   * scoped page budget. Context only: never part of the page cursors and never
   * a transcript row of its own.
   */
  historyContext?: UiMessage[];
  /**
   * Physical run openings for the same chain. Additive metadata sent with a
   * scoped delegation read: it tells a renderer which context Task call has
   * been *reached* by a window rather than merely owning chain context. Older
   * hosts omit it; a renderer must then fall back to the conservative
   * whole-chain rule instead of guessing a run head.
   */
  historyRuns?: SessionHistoryRun[];
  /**
   * Present (`"announce"`) when the page's messages and cursors use canonical
   * announcement ranks instead of physical offsets. Its absence is the
   * legacy physical contract.
   */
  /**
   * Present (`"childRunFacts"`) only when this bounded latest main answer
   * applied the `projectChildFacts` display projection: eligible cold child
   * rows were omitted and their per-call facts ride on the retained `Task`
   * rows as `childRunFacts`. Absent means the legacy full-span answer (an
   * older host, an ineligible read, or no opt-in) and no bound is claimed.
   */
  mainDisplayProjection?: "childRunFacts";
  /**
   * Present (`true`) only when this answer was served by the host's
   * independent delegation-run path — the `delegationRuns` opt-in was
   * honoured, so non-structural delegate child rows were omitted rather
   * than shelled (boot) or spanned in full (display). Absent means the
   * legacy path served the read, including every host that predates the
   * opt-in; readers must keep the legacy shell/span rules and must never
   * treat an absent flag as an independent answer. Only the literal
   * `true` counts; any other value is malformed and reads as absent.
   */
  delegationRuns?: true;
  /**
   * Per-call summaries of the runs this independent answer shortened.
   * Present only on the independent runtime response (`delegationRuns:
   * true` on an eligible `runtimeProjection` cold boot); an older host
   * that echoes the flag without this metadata has not sent a complete
   * independent answer, and consumers must refuse the independent
   * bootstrap rather than guess the omitted rows are gone for good.
   * Validate with `delegationRunHistoryForDetail`.
   */
  delegationRunHistory?: DelegationRunHistorySummary[];
  order?: "announce";
  /** Zero-based offset of the first message returned by a bounded history read. */
  messageStart?: number;
  /** Exclusive physical end of a bounded read; not the deduplicated length. */
  messageEnd?: number;
  hasMoreAfter?: boolean;
  /** True when older messages must be requested with another bounded read. */
  hasMoreBefore?: boolean;
  /** The checkpoint that governs the next model request, i.e. the last of
   * `compactions`. Restored by the runtime on load. */
  compaction?: ContextCompactionRecord;
  /** Every durable checkpoint, oldest first: the transcript shows one row per
   * compaction, the way Codex emits one `ContextCompaction` turn item each. */
  compactions?: ContextCompactionRecord[];
};

/**
 * @deprecated Not surfaced in settings and not persisted through to the
 * runtime. Retained as the runtime's construction-time override, which the
 * tests use to build a compaction-disabled session.
 */
export type ContextCompactionSettings = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
};

/**
 * The durable position a checkpoint covers, captured before the summary request.
 *
 * A checkpoint replaces history the host has already written, so it is only
 * valid for the transcript it was generated from. The runtime captures this
 * triple together with the transcript rows before it awaits the model, records
 * it on the checkpoint, and the append is accepted only while the durable rows
 * up to `throughMessageId` still hash to `prefixDigest`. `baseCheckpointId`
 * names the checkpoint in force when the capture was taken, so a concurrent
 * rebuild cannot be summarized as if it were plain history.
 */
export type CompactionSource = {
  /** Last durable row the checkpoint covers; nothing after it is summarized. */
  throughMessageId: string;
  /**
   * Digest of the durable rows through `throughMessageId` at capture time.
   * The scheme is carried by a tag prefix: `sha256:` digests the mixed
   * parent+child prefix (legacy checkpoints), while `sha256-main-v1:`
   * digests the parent-only subsequence through the last parent row.
   * Readers compare the string verbatim and dispatch on the tag.
   */
  prefixDigest: string;
  /** Checkpoint the captured line was already filed against, if any. */
  baseCheckpointId: string | null;
};

/**
 * One consistent read of the durable session line.
 *
 * `messages` is the persisted transcript in row order, `compactions` every
 * durable checkpoint oldest first, and `source` the boundary those two were
 * read at. `source: null` means the session has no durable row to anchor a
 * checkpoint to, which is a refusal rather than a reason to invent one.
 */
export type CompactionSourceSnapshot = {
  messages: UiMessage[];
  compactions: ContextCompactionRecord[];
  source: CompactionSource | null;
  /**
   * The source at an explicitly requested `throughMessageId` boundary,
   * served only when the read carried that optional parameter. It names
   * the requested boundary, hashes the same snapshot's logical prefix
   * through it, and carries the same `baseCheckpointId` as the tail
   * `source` above. `null` when the snapshot holds no usable capture at
   * that boundary. Absent on reads that did not request a boundary and
   * on hosts that predate the parameter: an anchored filing against
   * such a read must fail rather than borrow the tail proof.
   */
  anchorSource?: CompactionSource | null;
};
export type ContextCompactionRecord = {
  id: string;
  summary: string;
  firstKeptMessageId?: string;
  throughMessageId: string;
  /**
   * Host-stamped effective canonical coordinate of the through row (stored
   * announceOrder when >0, else physical index+1; on a mixed legacy/stamped
   * line the host's served coordinate is remapped per stamped run, so the
   * mark places after the last legacy row). Optional/additive: absent on
   * legacy records (anchor placement) and on returns from an old host.
   * Single number; stamped ties break by transcript position.
   */
  throughCoord?: number;
  /** Structured position of the through row, projected at read from `throughMessageId`; absent when the anchor row is unknown. */
  throughPosition?: CanonicalPosition;
  /**
   * The logical (projection) boundary of a busy rebuild whose physical
   * filing row (`throughMessageId`) is the later drain capture tail: the
   * frozen cut the projection actually ended at, and therefore the row
   * the divider belongs after. Present only when that cut is distinct
   * from the filing row; absent means the physical boundary above is the
   * placement anchor, exactly as legacy records behave. The logical
   * coordinates are host-derived from this id (never caller-stamped).
   */
  logicalThroughMessageId?: string;
  /** Host-stamped effective canonical coordinate of the logical through row; absent when unknown. */
  logicalThroughCoord?: number;
  /** Structured position of the logical through row, projected at read from `logicalThroughMessageId`; absent when unknown. */
  logicalThroughPosition?: CanonicalPosition;
  tokensBefore: number;
  usage?: unknown;
  retainedTail?: unknown[];
  details?: unknown;
  providerId?: string;
  modelId?: string;
  /**
   * The durable boundary this checkpoint was generated from.
   *
   * Absent on records written before the runtime captured its source, and on
   * hosts that do not serve a durable transcript read: those are read back by
   * their `throughMessageId` alone. A record that has one is only valid while
   * the host still holds that same prefix.
   */
  source?: CompactionSource;
  createdAt: string;
};

/** What the context inspector shows about the installed checkpoint. */
export type ContextCompactionStatus = {
  /** How many checkpoints this session has installed, oldest counted as 1. */
  generation: number;
  /** Estimated tokens the summary itself occupies in the model context. */
  summaryTokens: number;
};

/**
 * Which compaction family produced a checkpoint.
 *
 * `summary` spends a model request on a summary of the range behind the
 * boundary, `fresh_window` rolls the window over without summarizing it, and
 * `task_flow` rebuilds a deterministic prefix from the raw conversation: real
 * user and assistant text in order, with tool traffic folded into historical
 * receipts. A task-flow checkpoint never asks the model for a replacement
 * summary.
 *
 * `context_restore` is the inverse checkpoint an undo appends. It reverts one
 * task-flow rebuild back to the latest real compaction (or, when the session
 * never compacted, to the raw history), and is never a summary of anything.
 */
export type ContextCompactionStrategy =
  | "summary"
  | "fresh_window"
  | "task_flow"
  | "context_restore";

/**
 * Which projection a deterministic rebuild installed.
 *
 * `task_flow` keeps the conversation and folds the work into short historical
 * receipts, so the model can continue the checklist and the tool work it was
 * doing. `message_flow` keeps only what was said: every user message with its
 * text and attachment paths, the assistant's direct replies, recorded
 * failures, and the real `asktool` question/answer pairs — no receipts at all.
 *
 * Both are legacy recorded modes: checkpoints that name them keep decoding
 * and replaying exactly as they did, but no new manual rebuild installs
 * either. `hybrid` is the single projection a new manual rebuild installs:
 * history through the latest positively finalized user-facing assistant
 * response is rebuilt as message flow, and everything strictly after that
 * response is rebuilt as task flow. A manual rebuild request may still carry
 * an old mode (or none) for source compatibility; the runtime ignores that
 * selection on new requests and installs `hybrid`. Historical records are
 * never rewritten.
 *
 * All three are the same checkpoint family (`task_flow`) with the same
 * retained tail shape; the mode only selects the projection. A checkpoint that
 * never recorded one was written by the default projection, so absent or
 * unknown values read as `task_flow`.
 */
export type ContextRebuildMode = "task_flow" | "message_flow" | "hybrid";

/**
 * Whether an assistant row was positively finalized at real execution end:
 * `final` only on a user-facing assistant response the runtime finalized,
 * `non_final` on every other settled assistant row, absent on legacy rows.
 * The canonical definition lives with `UiMessage` in messages.ts; re-exported
 * here so rebuild consumers need one import for both vocabularies.
 */
export type { ResponseFinality } from "./messages.js";

/**
 * The active checkpoint's identity, reduced to what manual rebuild/undo
 * preflight and deadline reconciliation need: `id`, plus the `strategy` and
 * `rebuildMode` lifted verbatim from its `details` when recorded there.
 * Absent fields keep the existing normalization — no recorded strategy is
 * not a rebuild family, and no recorded (or unknown) mode reads as the
 * default projection. No summary text, retained tail, or source boundary
 * crosses with this shape.
 */
export type SessionContextCheckpoint = {
  id: string;
  strategy?: string;
  rebuildMode?: string;
};

/**
 * The `session.getContextState` answer: the same decorated `SessionSummary`
 * header `session.getSummary` serves, plus the projected active checkpoint
 * (`session.get`'s `compaction`) or `null` when none is in force. Internal
 * only; the transcript body never crosses with it.
 */
export type SessionContextState = {
  session: SessionSummary | null;
  checkpoint: SessionContextCheckpoint | null;
};

/**
 * Countable facts about a task-flow rebuild. Counts and a version only: the
 * record must never carry conversation text, and every surface renders the
 * same numbers for the same checkpoint.
 */
export type TaskFlowStats = {
  version: 1;
  /** Messages read from the raw transcript. */
  sourceMessages: number;
  /** Messages the projection produced. */
  projectedMessages: number;
  /** User messages preserved with their original role and order. */
  preservedUsers: number;
  /** Assistant messages preserved with their original role and order. */
  preservedAssistants: number;
  /** Thinking blocks dropped from before the boundary. */
  droppedThinking: number;
  /** Ordinary tool calls folded into historical receipts. */
  toolReceipts: number;
  /** Hosted web search rounds folded into metadata receipts. */
  hostedSearchReceipts: number;
  /** Delegation calls (Task/TaskWait/TaskList/TaskSteer/TaskStop) receipted. */
  delegations: number;
  /** Successful `Skill` call/result pairs kept verbatim. */
  skillCalls: number;
  /** Successful `asktool` call/result pairs kept verbatim. */
  askToolCalls: number;
  /** Successful `TodoWrite` calls folded into one committed list. */
  todoWrites: number;
  /** Transcript messages that contributed nothing to the projection. */
  droppedMessages: number;
  /**
   * Generated historical receipts shortened to their fixed label budget.
   * Original user and assistant text is never truncated; only this module's
   * own receipt lines are capped.
   */
  truncatedReceipts: number;
};

/**
 * Before/after model-input context estimates stamped when a checkpoint was
 * installed. Both numbers come from the same runtime estimator over the
 * current request and the candidate request, never from provider billed usage
 * or message counts. Absent on checkpoints written before this metric existed.
 */
export type ContextUsageEstimate = {
  version: 1;
  beforeTokens: number;
  afterTokens: number;
  measurement: "estimate";
};
/**
 * One compaction, as the transcript renders it — Codex emits a
 * `ContextCompaction` turn item per compaction and this is its equivalent.
 *
 * Both the durable record and the live `compaction_end` event carry a mark
 * rather than the record itself: a record holds the whole summary and retained
 * tail, which is far too much payload for a stream event.
 */
export type ContextCompactionMark = ContextCompactionStatus & {
  id: string;
  /**
   * Physical filing boundary: the last durable row the checkpoint's
   * retained tail and source proof are filed through. The divider
   * renders right after it unless a distinct logical boundary below is
   * present, in which case placement follows the logical fields.
   */
  throughMessageId: string;
  /** Host-stamped coordinate of throughMessageId; absent = anchor rule. */
  throughCoord?: number;
  /** Structured position of the through row; absent = scalar/anchor rule. */
  throughPosition?: CanonicalPosition;
  /**
   * Logical (projection) boundary of a busy rebuild, distinct from the
   * physical filing row in `throughMessageId`; the divider places after
   * this row. Absent = place by the physical boundary above.
   */
  logicalThroughMessageId?: string;
  /** Host-stamped coordinate of logicalThroughMessageId; absent = scalar/anchor rule for the logical anchor. */
  logicalThroughCoord?: number;
  /** Structured position of the logical through row; absent = scalar/anchor rule for the logical anchor. */
  logicalThroughPosition?: CanonicalPosition;
  /** False when the window rolled over without asking for a summary. */
  summarized: boolean;
  /** Checkpoint family; absent on records written before it was stamped. */
  strategy?: ContextCompactionStrategy;
  /** Deterministic rebuild counts, present only for a `task_flow` mark. */
  taskFlow?: TaskFlowStats;
  /**
   * Which projection the rebuild installed, present only on a `task_flow`
   * mark. A record without one — including any record persisted before the
   * mode existed — was written by the default projection and reads as
   * `task_flow`; the mark never guesses a newer mode.
   */
  rebuildMode?: ContextRebuildMode;
  /**
   * Before/after model-input estimate of the checkpoint that was installed.
   * Absent on older records and on malformed details; never defaulted to zero.
   */
  contextUsage?: ContextUsageEstimate;
  /**
   * `context_restore` only: the rebuild this inverse checkpoint reverted. Audit
   * metadata — an undo always returns to the latest real compaction, never to
   * an earlier rebuild.
   */
  undoOf?: string;
  /**
   * Present when summary generation failed and the checkpoint carries only a
   * recovery notice plus a retained tail; the row must not present that
   * notice as a summary.
   */
  fallback?: ContextCompactionFallback;
  /**
   * Main-session self-handoff identity, present only when this checkpoint
   * was installed by a main handoff (`details.mainHandoff` valid). Carries
   * the durable record's `{version: 1, generation}` identity only — never
   * the handoff body, which lives solely in the retained tail. Ordinary
   * rebuilds and undo restores never carry it, so a renderer can tell a
   * handoff divider from a plain history rebuild without guessing.
   */
  mainHandoff?: {
    version: 1;
    generation: number;
    /** Durable generation timing + frozen trigger evidence, when recorded. */
    handoffActivity?: DelegationHandoffActivityTiming;
  };
};

export type ContextCompactionReason = "manual" | "threshold" | "overflow";
export type ContextCompactionFallback = "retained_tail";

export type MessageRevisionSummary = {
  revisionIndex: number;
  isActive: boolean;
  createdAt: string;
  messageCount: number;
};
/**
 * The scoped deletion ranges the scoped host delete accepts. The optional
 * `scope` of `SessionDeleteMessagesInput` is what may be absent: without it
 * the IPC channel routes to the ids-only legacy host delete (a user target
 * through the row before the next independent top-level user — hidden child
 * and same-turn steering rows stay inside the turn — any other role only
 * itself). An explicit scope is never defaulted: a range main or the host
 * cannot implement fails the call instead of falling back to the legacy one.
 */
export type SessionDeleteMessagesScope = "turn" | "after" | "revision";

/** Host-owned bounded message deletion; `expectedRevision` guards `revision`. */
export type SessionDeleteMessagesInput = {
  sessionId: string;
  messageId: string;
  scope?: SessionDeleteMessagesScope;
  /** Current 1-based revision of the anchor; required for `revision` only. */
  expectedRevision?: number;
};

/** Host-owned result of a bounded message deletion; no transcript payload. */
export type SessionDeleteMessagesResult = {
  ok: boolean;
  sessionId: string;
  deletedIds: string[];
  keptCount: number;
  lastSeq: number;
};

/**
 * Host-authoritative delete scope availability for one anchor. The host
 * selects these from the canonical transcript with the same anchor rule and
 * turn boundary as scoped deletion: `revision` only for a multi-version
 * family, `turn` always for a valid anchor, `after` only when rows follow
 * the anchor turn. Availability is not a deletion guarantee — mutation-time
 * guards still apply. `activeRevision` is the host-resolved current version
 * a revision deletion must name as `expectedRevision`.
 */
export type SessionDeleteMessageOptionsResult = {
  ok: boolean;
  sessionId: string;
  messageId: string;
  scopes: SessionDeleteMessagesScope[];
  revisionCount: number;
  activeRevision: number;
};

/** Host-owned result of a physical tail deletion; no transcript payload. */
export type SessionDeleteTailFromResult = {
  ok: boolean;
  sessionId: string;
  deletedIds: string[];
  keptCount: number;
  lastSeq: number;
};

export type AgentStatus = {
  sessionId: string;
  isRunning: boolean;
  currentTurnId?: string;
  modelId?: string;
  pendingToolConfirmations: number;
  activity?: AgentActivity;
  /**
   * Delegations this process is executing right now (ADR 0353). The
   * renderer restores status on session open; a user-origin continuation
   * runs while the parent turn is idle, so `isRunning` alone cannot tell
   * a genuine live continuation from a persisted `running` Task marker
   * left by a previous process. Absent means the status source does not
   * report live delegations (legacy/native) and says nothing.
   */
  executingDelegationIds?: string[];
};

/** Bounded provider diagnostics shown while the runtime waits before retrying. */
export type AgentActivityError = {
  code: string;
  message: string;
  providerStatus?: number;
  /** Transport errno behind a NETWORK_ERROR, e.g. ENOTFOUND or ECONNRESET. */
  networkCode?: string;
};

/** Coarse child-agent action shown while the parent waits on delegates. */
export type AgentActivityAgentPhase = "waiting-model" | "thinking" | "tool";

export type AgentActivityAgent = {
  name: string;
  lastPhase?: AgentActivityAgentPhase;
  lastToolName?: string;
};

/** The runtime phase that explains a quiet interval in an active turn. */
export type AgentActivity =
  | { phase: "starting"; since: number }
  | { phase: "waiting-model"; since: number }
  | { phase: "preparing"; since: number }
  | {
      phase: "compacting";
      since: number;
      reason: ContextCompactionReason;
    }
  | { phase: "recovering"; since: number }
  | {
      phase: "retrying";
      since: number;
      attempt: number;
      /** The retry budget is unbounded for this active turn. */
      infinite?: boolean;
      retryDelayMs?: number;
      error?: AgentActivityError;
    }
  | {
      phase: "waiting-subagents";
      since: number;
      subagentCount: number;
      /** Running targets, in wait order, with the latest coarse child action. */
      agents?: AgentActivityAgent[];
    };

/** Host-owned global search, grouped and paginated by session. */
export type SessionMessageMatch = {
  messageId: string;
  role: "user" | "assistant";
  createdAt: string;
  snippet: string;
};

export type SessionSearchHit = {
  session: SessionSummary;
  projectName?: string | null;
  metadataMatch: boolean;
  messageCount: number;
  matches: SessionMessageMatch[];
};

export type SessionSearchPage = {
  hits: SessionSearchHit[];
  nextOffset: number | null;
};

export type SessionSearchContext = {
  /** Read-only canonical text projection; no mutation or model-facing fields. */
  messages: Pick<UiMessage, "id" | "role" | "content" | "createdAt" | "toolName">[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  previousMatchId: string | null;
  nextMatchId: string | null;
};

export type SessionSearchContextRequest = {
  sessionId: string;
  messageId: string;
  query: string;
  direction?: "around" | "before" | "after";
};
