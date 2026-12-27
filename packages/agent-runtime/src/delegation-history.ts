/**
 * Rebuild a delegate's model context from its persisted transcript rows
 * (ADR 0279).
 *
 * Every row a delegate emits lands in the session transcript with
 * `parentToolCallId` (the `Task` call that spawned it) and `agentName`. Those
 * rows are written for review and never replayed into the parent's context
 * (`session-transcript.ts` skips them when it restores the parent transcript)
 * — but they carry everything a resumed delegate needs: tool call/result
 * pairs, thinking blocks, and the original `task` on the first `Task` tool
 * row's arguments.
 *
 * A chain is the sequence of `Task` calls that share one delegate session: the
 * first call plus every `resume`. Rows are keyed by the *call*, so
 * reconstructing the chain means selecting every row whose `parentToolCallId`
 * is one of the chain's calls.
 *
 * The conversion shares its leaf shapes with `SessionTranscript.restore`
 * through `transcript-row-messages.ts`: how an assistant row becomes reasoning
 * and text blocks, how an orphan tool row gets a carrier, how a persisted result
 * becomes a pi-ai tool result. What stays here is this reader's own policy:
 * admission (failed rows stay transcript-only, an aborted row is kept), the
 * per-row provider identity each row recorded (the resume model only fills
 * rows with no recorded source), emission order, image hydration from
 * `delegateUserContent`, and the budget and checkpoint arithmetic. The session
 * transcript additionally replays hosted-search parts, which a delegate never
 * carries.
 */

import { estimateTokens } from "./pi-runtime-estimates.js";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  Api,
  ToolCall,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  MAX_RESUMABLE_LISTED_FILES,
  isDelegationHandoffCheckpoint,
  isDelegationHandoffDirective,
  isValidAgentId,
  splitInlineContent,
  type DelegationHandoffCheckpoint,
  type DelegationHandoffDirective,
  type MessageAttachment,
  type UiMessage,
} from "@pi-desktop/shared";
import { isRecord, timestampMs } from "./agent-messages.js";
import type { ContextBudgetLimits } from "./context-budget.js";
import {
  apiBindingForProviderModel,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  assistantRowMessage,
  carryToolCall,
  syntheticToolCarrier,
  toolResultFromUi,
  type AssistantTransportIdentity,
} from "./transcript-row-messages.js";

/**
 * Agent identity as persisted on a historical `Task` row, read back for
 * restart/recovery. New rows carry the stable definition id verbatim
 * (lowercase letters, digits, dashes — see the shared definition parser),
 * so the legacy slug reading below is identity-preserving for them; it only
 * matters for pre-unification rows whose recorded `agent` was raw model
 * input ("Explorer", "explorer.md", "EXPLORER ") next to delegate rows
 * stamped with the definition name. Empty stays empty so nameless rows keep
 * being skipped by callers. Runtime-local on purpose: shared no longer
 * slugifies identities, and no new row is written through this.
 */
export function persistedAgentName(value: string): string {
  const basename = value
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .split("/")
    .pop()!
    .replace(/\.md$/i, "");
  return basename.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/** Agent identity one persisted `Task` row recorded, read back verbatim. */
export type PersistedTaskIdentity = {
  /**
   * Display name the row recorded (`details.agent`): the exact stamp
   * delegate rows carry as `agentName`, so selection and report gates
   * compare against it directly.
   */
  agentName: string;
  /**
   * Stable definition id the row recorded (`details.agentId`, or the
   * canonical-id `agent` argument on an accepted spawn — an accepted spawn
   * addresses a definition by id only, so an id-form value is the recorded
   * id while raw non-id legacy input is not). Absent when the row recorded
   * no id at all.
   */
  agentId?: string;
};

/**
 * The one persisted-identity resolution shared by chain rebuild and
 * delegation recovery, so history replay and recovered reports gate on the
 * same recorded facts. Two identities, each read as recorded — never one
 * derived from the other: slugifying the id into a display name breaks every
 * comparison whenever id and display name diverge beyond case. The slug fold
 * ({@link persistedAgentName}) remains only the legacy fallback for rows that
 * recorded no display name at all. `undefined` when the row recorded no
 * usable identity, so callers keep skipping nameless rows.
 */
export function persistedTaskIdentity(
  args: Record<string, unknown> | undefined,
  details: Record<string, unknown> | undefined,
): PersistedTaskIdentity | undefined {
  const recordedAgentId =
    typeof details?.agentId === "string" && details.agentId.trim()
      ? details.agentId.trim()
      : typeof args?.agent === "string" && isValidAgentId(args.agent.trim())
        ? args.agent.trim()
        : undefined;
  const recordedName =
    typeof details?.agent === "string" && details.agent.trim()
      ? details.agent.trim()
      : undefined;
  const agentName =
    recordedName ??
    persistedAgentName(
      typeof args?.agent === "string"
        ? args.agent
        : typeof details?.agent === "string"
          ? details.agent
          : "",
    );
  if (!agentName) return undefined;
  return { agentName, ...(recordedAgentId ? { agentId: recordedAgentId } : {}) };
}
/** One chain of `Task` calls that share a delegate session. */
export type DelegationChain = {
  /** Stable identity across every `resume`; never appears in a tool or prompt. */
  delegateSessionId: string;
  /** Every `Task` toolCallId on this chain, oldest first. */
  toolCallIds: string[];
  /** Every `delegationId` issued on this chain, oldest first. */
  delegationIds: string[];
  agentName: string;
  /** Stable definition id of the chain's agent; display names never address a `Task` call. Absent only on chains rebuilt from pre-unification rows that recorded no id. */
  agentId?: string;
  /** Read-only tool targets, accumulated across the whole chain. */
  readFiles: string[];
  /** Cumulative lines the chain's read-only tools have produced. */
  readLineCount: number;
  /** First `task` brief; seeds the resumed run's opening user turn. */
  originalTask?: string;
  /** Settled `delegationId` of the chain's latest run, for the prompt listing. */
  latestDelegationId?: string;
  /** Latest run's one-line objective, from the `description` or `task` text. */
  latestObjective?: string;
  /** Provider/model used by the latest run; resume must keep it. */
  latestModelId?: string;
  /** `providerId/modelId` key the latest run resolved (ADR 0279 §4). */
  latestModelKey?: string;
  /** Settled status of the latest run; `running` while it works. Historical
   * context only: no status bans continuation (ADR 0279). */
  latestStatus?: string;
  /**
   * Installed self-handoff checkpoints on this chain, newest first.
   *
   * A resume restores the newest one whose boundary cursor still exists in the
   * persisted rows; older entries stay as the fallback when the newest cannot
   * be placed. Empty means no handoff was ever installed — the pre-checkpoint
   * full-history seed applies exactly as before.
   */
  handoffCheckpoints?: DelegationHandoffCheckpoint[];
  /** Latest activity timestamp; orders the prompt listing, newest first. */
  lastActivityAt: number;
  /** Immediate delegating parent run, when this chain was spawned by one. */
  parentDelegationId?: string;
  /** Parent delegation chain id, stable across the parent's own resumes. */
  parentChainId?: string;
  /** Effective permission ceiling of this chain's latest run, when recorded. */
  permissionScope?: string;
  /** Worktree key this chain's runs own, when any run was isolated. Persists
   * so owner resolution survives a restart or live-record pruning. */
  worktreeKey?: string;
  /** This chain verifiably executed in the session workspace (it owned no
   * worktree of its own). Persisted at spawn alongside `worktreeKey` so
   * owner resolution reads the same fact after a restart as it did live. */
  sessionWorktree?: boolean;
};

export type ResumableChain = DelegationChain & {
  latestDelegationId: string;
  latestObjective: string;
};

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "BrowserPreview"]);

export function isReadOnlyToolName(name: string): boolean {
  return READ_TOOLS.has(name);
}

/**
 * Extract read-only tool targets from a delegate's tool rows. Write-tool
 * targets are deliberately excluded: the parent needs to know what a delegate
 * *saw*, and write serialization is already the path lock's job.
 */
export function extractReadFiles(rows: readonly UiMessage[]): {
  files: string[];
  lineCount: number;
} {
  const files: string[] = [];
  let lineCount = 0;
  for (const row of rows) {
    if (row.role !== "tool" || !row.toolName || !READ_TOOLS.has(row.toolName)) {
      continue;
    }
    const target = readToolTarget(row);
    if (target) files.push(target);
    lineCount += readToolLineCount(row);
  }
  return { files: uniquePreserveOrder(files), lineCount };
}

function uniquePreserveOrder(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function readToolTarget(row: UiMessage): string | undefined {
  const args = isRecord(row.toolArgs) ? row.toolArgs : undefined;
  const direct =
    typeof args?.path === "string"
      ? args.path
      : typeof args?.file_path === "string"
        ? args.file_path
        : typeof args?.pattern === "string"
          ? args.pattern
          : undefined;
  return direct?.trim() || undefined;
}

function readToolLineCount(row: UiMessage): number {
  // A projected read row carries the original result's line count on its
  // summary (`readResultLineCount`) instead of the body: that count is the
  // statistic exactly, with no text left to measure. Rows projected before
  // the field existed omit it and fall through to whatever text survives.
  const preserved = row.childPayloadSummary?.readResultLineCount;
  if (
    row.childPayloadSummary !== undefined &&
    typeof preserved === "number" &&
    Number.isFinite(preserved) &&
    preserved >= 0
  ) {
    return preserved;
  }
  const text = toolResultText(row);
  if (!text) return 0;
  // A line count is all this gate needs; exact accounting is not load-bearing.
  return text.split("\n").length;
}

function toolResultText(row: UiMessage): string | undefined {
  const raw = row.toolResult;
  if (typeof raw === "string") return raw;
  if (!isRecord(raw)) return undefined;
  const content = raw.content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        isRecord(block) && typeof block.text === "string" ? block.text : "",
      )
      .join("\n");
  }
  if (typeof raw.text === "string") return raw.text;
  return undefined;
}

/**
 * Select this chain's rows out of a session transcript, in order.
 *
 * `Task` tool rows themselves carry no `parentToolCallId` (they belong to the
 * parent), so callers pass the chain's calls in and get back the delegate's own
 * rows only.
 */
export function selectChainRows(
  transcript: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds" | "agentName">,
): UiMessage[] {
  const calls = new Set(chain.toolCallIds);
  return transcript.filter(
    (row) =>
      typeof row.parentToolCallId === "string" &&
      calls.has(row.parentToolCallId) &&
      row.agentName === chain.agentName,
  );
}

/**
 * The first user turn of a resumed delegate is the original `task`, recovered
 * from the persisted `Task` tool arguments. Returns `undefined` when the row or
 * its arguments are gone (a truncated branch), in which case the chain is not
 * resumable and the caller reports it as unknown.
 */
export function originalTaskFromTranscript(
  transcript: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds">,
): string | undefined {
  const first = chain.toolCallIds[0];
  if (!first) return undefined;
  const row = transcript.find(
    (candidate) =>
      candidate.role === "tool" &&
      candidate.toolName === "Task" &&
      candidate.toolCallId === first,
  );
  if (!row) return undefined;
  const args = isRecord(row.toolArgs) ? row.toolArgs : undefined;
  const task = typeof args?.task === "string" ? args.task.trim() : "";
  return task || undefined;
}

export function taskObjectiveFromArgs(args: unknown): string {
  if (!isRecord(args)) return "";
  const description =
    typeof args.description === "string" ? args.description.trim() : "";
  if (description) return description;
  const task = typeof args.task === "string" ? args.task.trim() : "";
  return task;
}

/**
 * Whether a persisted `Task` row was written by a direct user continuation
 * (`toolArgs.source === "user"`), not by a parent model `Task` call.
 *
 * User-direct continuations write these rows today (ADR 0353). They are
 * recognized so the parent transcript rebuild never replays a user-origin
 * marker as if the model had issued that `Task` call, while chain and
 * recovery rebuilds still count the run itself.
 */
export function isUserOriginTaskRow(message: UiMessage): boolean {
  if (message.role !== "tool" || message.toolName !== "Task") return false;
  const args = message.toolArgs as Record<string, unknown> | undefined;
  return !!args && args.source === "user" && typeof args.resume === "string";
}

/**
 * One delivered instruction of a chain, with the persisted row that carried it.
 *
 * A `Task` invocation delivers the chain's opening task and every later
 * `Task(resume)` directive; a user continuation of the chain is the same
 * instruction delivered twice in the transcript — a parent `Task` marker row
 * and its tagged child echo row. Identity, not text, decides which is which:
 * the invocation's `toolCallId` and the echo's `parentToolCallId` are the same
 * value, so one instruction stays one directive while two intentionally
 * identical instructions stay two.
 */
export type DelegationDirective = {
  /** `Task` toolCallId that delivered the instruction, when one did. */
  toolCallId?: string;
  /** Persisted child row that delivered the instruction, when one exists. */
  rowId?: string;
  /** The instruction exactly as delivered; images ride in `attachments`. */
  text: string;
  /** Durable attachment refs (no inline bytes). */
  attachments?: MessageAttachment[];
  /** True for the chain's opening instruction, which is preserved once. */
  opening: boolean;
  /** Row this directive renders through; hydrated by the resume caller. */
  row: UiMessage;
};

function directiveAttachmentRefs(
  row: UiMessage,
): MessageAttachment[] | undefined {
  const images = row.attachments?.filter((attachment) => attachment.kind === "image");
  if (!images?.length) return undefined;
  return images.map(({ data: _data, ...rest }) => rest);
}

function directiveKey(directive: {
  toolCallId?: string;
  rowId?: string;
}): string | undefined {
  return directive.toolCallId ?? directive.rowId;
}

/**
 * Every instruction this chain delivered, in transcript order, each once.
 *
 * Sources are provenance only — a successful `Task` invocation row, or a
 * tagged child row the runtime itself created for a delivered direction. A
 * plain user row is never classified as an instruction. The child echo row of
 * a user continuation is matched to its `Task` invocation by identity
 * (`parentToolCallId` equals `toolCallId`), never by text, so the same words
 * sent twice stay two directives and one continuation is never doubled.
 */
export function chainDeliveryDirectives(
  transcript: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds" | "agentName">,
): DelegationDirective[] {
  // One pass indexes provenance by identity: the first successful Task row
  // and the first steering echo per chain call, plus every chain steering
  // row in transcript order. First-match wins, exactly as the per-call
  // `find` scans did; the indexes live only for this derivation.
  const calls = new Set(chain.toolCallIds);
  const callById = new Map<string, { row: UiMessage; position: number }>();
  const echoByParent = new Map<string, UiMessage>();
  const steeringRows: Array<{ row: UiMessage; position: number }> = [];
  transcript.forEach((row, position) => {
    if (
      row.role === "tool" &&
      row.toolName === "Task" &&
      typeof row.toolCallId === "string" &&
      calls.has(row.toolCallId) &&
      !callById.has(row.toolCallId)
    ) {
      callById.set(row.toolCallId, { row, position });
    } else if (
      row.role === "user" &&
      row.steering === true &&
      typeof row.parentToolCallId === "string" &&
      calls.has(row.parentToolCallId)
    ) {
      if (!echoByParent.has(row.parentToolCallId)) {
        echoByParent.set(row.parentToolCallId, row);
      }
      if (row.agentName === chain.agentName) {
        steeringRows.push({ row, position });
      }
    }
  });
  const ordered: Array<{
    directive: DelegationDirective;
    position: number;
    order: number;
  }> = [];
  const consumedRows = new Set<string>();
  for (const toolCallId of chain.toolCallIds) {
    const entry = callById.get(toolCallId);
    const call = entry?.row;
    // A failed invocation never delivered work to a delegate, so it is not an
    // instruction of the chain.
    if (!call || call.isError || call.toolStatus === "error") continue;
    const args = isRecord(call.toolArgs) ? call.toolArgs : undefined;
    const text = typeof args?.task === "string" ? args.task : "";
    const echo = echoByParent.get(toolCallId);
    if (echo) consumedRows.add(echo.id);
    const body = echo?.content ?? text;
    const attachments = echo ? directiveAttachmentRefs(echo) : undefined;
    if (!body.trim() && !attachments?.length) continue;
    const row: UiMessage = echo ?? {
      id: `handoff-task-${toolCallId}`,
      role: "user",
      content: text,
      createdAt: call.createdAt,
      status: "complete",
    };
    ordered.push({
      directive: {
        toolCallId,
        ...(echo ? { rowId: echo.id } : {}),
        text: body,
        ...(attachments?.length ? { attachments } : {}),
        opening: false,
        row,
      },
      position: entry.position,
      order: ordered.length,
    });
  }
  // A direction the runtime delivered through child steering keeps its own
  // persisted row; the opening task above is the only instruction that has no
  // row of its own.
  for (const { row, position } of steeringRows) {
    if (consumedRows.has(row.id)) continue;
    const attachments = directiveAttachmentRefs(row);
    if (!row.content?.trim() && !attachments?.length) continue;
    ordered.push({
      directive: {
        rowId: row.id,
        text: row.content ?? "",
        ...(attachments?.length ? { attachments } : {}),
        opening: false,
        row,
      },
      position,
      order: ordered.length,
    });
  }
  return ordered
    .sort(
      (left, right) => left.position - right.position || left.order - right.order,
    )
    .map((entry, index) => ({ ...entry.directive, opening: index === 0 }));
}

/**
 * The chain's delivered instructions, with a checkpoint's recorded list as the
 * durable base.
 *
 * A record outlives the rows it was built from (a truncated branch keeps the
 * checkpoint, not the transcript), so recorded entries come first and any
 * live instruction the record does not know about is appended in transcript
 * order. Matching is by identity again, so a record and its live row are one
 * directive and two identical texts remain two.
 */
export function mergeDeliveryDirectives(
  recorded: readonly unknown[],
  live: readonly DelegationDirective[],
): DelegationDirective[] {
  const liveByKey = new Map<string, DelegationDirective>();
  for (const directive of live) {
    const key = directiveKey(directive);
    if (key) liveByKey.set(key, directive);
  }
  const used = new Set<string>();
  const merged: DelegationDirective[] = [];
  for (const record of recorded) {
    if (!isDelegationHandoffDirective(record)) continue;
    const key = directiveKey(record);
    const liveEntry = key ? liveByKey.get(key) : undefined;
    if (liveEntry) used.add(key!);
    merged.push(liveEntry ?? directiveFromRecord(record, merged.length));
  }
  for (const directive of live) {
    const key = directiveKey(directive);
    if (key && used.has(key)) continue;
    merged.push(directive);
  }
  return merged.map((directive, index) => ({ ...directive, opening: index === 0 }));
}

function directiveFromRecord(
  record: DelegationHandoffDirective,
  index: number,
): DelegationDirective {
  const attachments = record.attachments?.filter(
    (attachment) => attachment.kind === "image",
  );
  const row: UiMessage = {
    id: record.rowId ?? `handoff-directive-${index}`,
    role: "user",
    content: record.text,
    createdAt: "",
    status: "complete",
    ...(attachments?.length ? { attachments } : {}),
  };
  return {
    ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
    ...(record.rowId ? { rowId: record.rowId } : {}),
    text: record.text,
    ...(attachments?.length ? { attachments } : {}),
    opening: Boolean(record.opening),
    row,
  };
}

/**
 * Convert a delegate's transcript rows into provider messages.
 *
 * Mirrors the parent's rebuild: an assistant row carries its text and thinking;
 * a tool row appends its call to the assistant above it and emits a paired
 * result. An orphan tool row (its assistant lost to a truncated branch) gets a
 * synthesized carrier so the pair stays well-formed — providers reject an
 * unpaired `toolUse`.
 *
 * Assistant transport identity is `model.provider` / `model.id` (the same
 * values live requests use), not the account row id. A vendorKey-bound model
 * has `model.provider !== provider.id`; tagging history with the account id
 * makes pi-ai treat same-model reasoning as foreign and empty
 * `reasoning_content` on Task(resume).
 */
/** A hydrated image attachment on a delegate row, with its bytes in memory. */
type RowImage = {
  path: string;
  name: string;
  kind: "image";
  mimeType?: string;
  size?: number;
  inlinePath?: string;
  data: string;
};

function rowImages(row: UiMessage): RowImage[] {
  return (row.attachments ?? []).flatMap((attachment): RowImage[] => {
    if (
      attachment.kind !== "image" ||
      typeof attachment.data !== "string" ||
      attachment.data.length === 0
    ) {
      return [];
    }
    return [
      {
        path: attachment.ref,
        name: attachment.name,
        kind: "image",
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
        ...(attachment.size !== undefined ? { size: attachment.size } : {}),
        ...(attachment.inlinePath ? { inlinePath: attachment.inlinePath } : {}),
        data: attachment.data,
      },
    ];
  });
}

/**
 * A user row's provider content: the text with each image at the position the
 * user placed it, or the images alone when the user sent no words. Returns
 * `undefined` for a row with neither, which has nothing to replay.
 */
function delegateUserContent(row: UiMessage): UserMessage["content"] | undefined {
  const text = row.content ?? "";
  const images = rowImages(row);
  if (!images.length) {
    return text.trim() ? [{ type: "text", text }] : undefined;
  }
  const { parts, trailing } = splitInlineContent(text, images);
  const blocks: Array<{ type: "text"; text: string } | ImageContent> = parts.flatMap(
    (part): Array<{ type: "text"; text: string } | ImageContent> =>
      part.kind === "text"
        ? part.text
          ? [{ type: "text" as const, text: part.text }]
          : []
        : [
            {
              type: "image" as const,
              data: part.attachment.data,
              mimeType: part.attachment.mimeType || "image/png",
            },
          ],
  );
  blocks.push(
    ...trailing.map(
      (image): ImageContent => ({
        type: "image",
        data: image.data,
        mimeType: image.mimeType || "image/png",
      }),
    ),
  );
  return blocks;
}

export function chainRowsToMessages(
  rows: readonly UiMessage[],
  provider: RuntimeProviderConfig,
  model: Model<Api>,
): Message[] {
  const api = apiBindingForProviderModel(provider).api;
  // Each history row replays under the identity it recorded, not the resume
  // model's: `providerId` is the account row that produced the turn, so a
  // resume bound to a different account (same model id is enough to match a
  // resume binding) must see that row as foreign and drop its thinking whole
  // in the request projection, signature included. Only a row from this
  // resume account — or a legacy row with no recorded source — is translated
  // to the bound model's transport identity (`model.provider` / `model.id`),
  // which is what live requests use. The row records no wire api, so the
  // api is the resume binding's, as in the session frame.
  const resumeIdentity: AssistantTransportIdentity = {
    api,
    provider: model.provider,
    model: model.id,
  };
  const identityForRow = (row: UiMessage): AssistantTransportIdentity => ({
    api,
    provider:
      !row.providerId || row.providerId === provider.id
        ? model.provider
        : row.providerId,
    model: row.modelId || model.id,
  });
  const messages: Message[] = [];
  let toolCarrier: AssistantMessage | undefined;

  for (const row of rows) {
    const timestamp = timestampMs(row.createdAt) || Date.now();
    if (row.role === "user") {
      toolCarrier = undefined;
      const content = delegateUserContent(row);
      if (!content) continue;
      const userMessage: UserMessage = { role: "user", content, timestamp };
      messages.push(userMessage);
    } else if (row.role === "assistant") {
      toolCarrier = undefined;
      // Failed provider responses stay transcript-only: replaying one would
      // hand the model a stopReason the provider never agreed to.
      if (row.status === "error" || row.isError || row.error) continue;
      const assistant = assistantRowMessage(row, identityForRow(row), timestamp);
      messages.push(assistant);
      toolCarrier = assistant;
    } else if (row.role === "tool") {
      if (!row.toolCallId || !row.toolName) continue;
      if (!toolCarrier) {
        toolCarrier = syntheticToolCarrier(resumeIdentity, timestamp);
        messages.push(toolCarrier);
      }
      carryToolCall(toolCarrier, row);
      messages.push(toolResultFromUi(row, timestamp));
    }
  }

  // A call-only turn with no text is a legitimate carrier; an assistant that
  // ended with neither text nor calls carries nothing to the model.
  return messages.filter(
    (message) =>
      message.role !== "assistant" || message.content.length > 0,
  );
}

/**
 * Seed a resumed run: original task as the first user turn, then history.
 *
 * An empty `originalTask` means the chain began with an image-only user input;
 * its hydrated first row is then the opening turn and no synthetic text turn is
 * added. The seed is truncated against the delegate's budget (ADR 0299 §7) so a
 * resumed run's first request fits its own window instead of overflowing on
 * arrival. Truncation drops the oldest tool results first and never splits a
 * call from its result; the task brief itself is always kept.
 */
export function seedDelegateMessages(options: {
  originalTask: string;
  rows: readonly UiMessage[];
  provider: RuntimeProviderConfig;
  model: Model<Api>;
  budget: ContextBudgetLimits;
}): Message[] {
  const history = chainRowsToMessages(options.rows, options.provider, options.model);
  // A chain that began with an image-only user input has no text brief: its
  // first user row is the picture, and fabricating an empty text turn ahead
  // of it would both lose the brief and break providers that reject empty
  // text blocks.
  const brief = options.originalTask.trim();
  if (!brief) {
    return truncateSeededMessages(history, options.budget.hardLimit);
  }
  const first: UserMessage = {
    role: "user",
    content: [{ type: "text", text: options.originalTask }],
    timestamp: timestampMs(options.rows[0]?.createdAt) || Date.now(),
  };
  const rest = history.filter(
    (message) =>
      !(
        message.role === "user" &&
        typeof message.content !== "string" &&
        message.content.length === 1 &&
        message.content[0]?.type === "text" &&
        message.content[0].text === options.originalTask
      ),
  );
  return truncateSeededMessages(
    [first, ...rest],
    options.budget.hardLimit,
  );
}

/**
 * The newest installed checkpoint whose boundary still exists in the persisted
 * rows, or `undefined` when none can be placed.
 *
 * Validity is checked against what the resume actually holds, not against the
 * record alone: a checkpoint whose `throughRowId` was lost to a truncated
 * branch describes a boundary this transcript no longer has, so the next older
 * checkpoint (or the pre-checkpoint full-history seed) is used instead.
 */
export function restorableHandoffCheckpoint(
  checkpoints: readonly DelegationHandoffCheckpoint[] | undefined,
  rows: readonly UiMessage[],
): DelegationHandoffCheckpoint | undefined {
  for (const checkpoint of checkpoints ?? []) {
    if (rows.some((row) => row.id === checkpoint.throughRowId)) return checkpoint;
  }
  return undefined;
}

/**
 * Seed a resumed run from an installed handoff checkpoint: the runtime-owned
 * system prompt stays where it is, then the chain's original task, the
 * delivered directions in order, the installed summary, and only the persisted
 * rows that came after the boundary — the execution history the handoff already
 * absorbed is never replayed.
 *
 * Returns `undefined` when the boundary row is missing, which is the caller's
 * signal to fall back to the full-history seed rather than install half a
 * context. The head and summary are protected from truncation (ADR 0299 §7
 * still bounds the whole seed); only the replayed tail is reduced.
 */
export function seedHandoffCheckpointMessages(options: {
  checkpoint: DelegationHandoffCheckpoint;
  /** This chain's persisted rows, hydrated, in transcript order. */
  rows: readonly UiMessage[];
  /** Delivered directions resolved (and hydrated) in delivery order. */
  directives: readonly UiMessage[];
  provider: RuntimeProviderConfig;
  model: Model<Api>;
  budget: ContextBudgetLimits;
}): Message[] | undefined {
  const cursor = options.rows.findIndex(
    (row) => row.id === options.checkpoint.throughRowId,
  );
  if (cursor < 0) return undefined;
  const head: Message[] = [];
  const originalTask = options.checkpoint.originalTask.trim();
  if (originalTask) {
    head.push({
      role: "user",
      content: [{ type: "text", text: options.checkpoint.originalTask }],
      timestamp: timestampMs(options.rows[0]?.createdAt) || Date.now(),
    });
  }
  head.push(
    ...chainRowsToMessages(options.directives, options.provider, options.model),
  );
  const installedAt = timestampMs(options.checkpoint.installedAt) || Date.now();
  const summary: UserMessage = {
    role: "user",
    content: options.checkpoint.summary,
    timestamp: installedAt,
  };
  const tail = chainRowsToMessages(
    options.rows.slice(cursor + 1),
    options.provider,
    options.model,
  );
  return truncateSeededMessages(
    [...head, summary, ...tail],
    options.budget.hardLimit,
    head.length + 1,
  );
}

/**
 * Bring a seeded chain under the delegate's hard limit (ADR 0299 §7).
 *
 * `messages[0]` is the original task brief and is never dropped. The oldest
 * tool results go first: they are the bulkiest entries, and the delegate can
 * re-read a file but cannot reconstruct its most recent turns. A result always
 * leaves together with its call, and a carrier left with neither text nor
 * calls is removed too, so the replay never holds an orphaned `toolUse` /
 * `toolResult` pair (providers reject those). If stripping every pair is not
 * enough, whole messages go oldest-first until only the brief is left; a brief
 * that alone crosses the limit is kept as is, because a resume cannot start
 * with less than its task.
 *
 * Sizes are measured with the per-message heuristic rather than
 * `estimateContextTokens`: that estimator anchors on the last assistant's
 * recorded usage, which still counts the history this truncation drops, so the
 * anchor could never fall below the limit no matter how much is removed.
 */
function truncateSeededMessages(
  messages: Message[],
  hardLimit: number,
  /**
   * Leading messages a checkpoint seed must keep: the original task, the
   * delivered directions, and the installed summary. The default protects only
   * the original task brief, which is the pre-checkpoint behavior.
   */
  protectedPrefix = 1,
): Message[] {
  const kept = [...messages];
  const tokenCounts = kept.map((message) => estimateTokens(message));
  let total = tokenCounts.reduce((sum, count) => sum + count, 0);
  if (total < hardLimit) return kept;

  // Phase 1: strip tool call/result pairs, oldest first.
  for (let i = protectedPrefix; i < kept.length && total >= hardLimit; ) {
    const message = kept[i];
    if (message.role !== "assistant") {
      i += 1;
      continue;
    }
    const callIds = new Set(
      message.content
        .filter((block): block is ToolCall => block.type === "toolCall")
        .map((block) => block.id),
    );
    if (callIds.size === 0) {
      i += 1;
      continue;
    }
    const content = message.content.filter((block) => block.type !== "toolCall");
    // A carrier whose calls are gone must not keep claiming "toolUse" — the
    // replay would hand the model a stopReason no provider produced (the same
    // rule chainRowsToMessages applies to failed rows above).
    const carrier: AssistantMessage | undefined =
      content.length > 0 ? { ...message, content, stopReason: "stop" } : undefined;
    const carrierTokens = carrier ? estimateTokens(carrier) : 0;
    // A carrier's results sit directly behind it, one per call, in order.
    let end = i + 1;
    while (end < kept.length) {
      const next = kept[end];
      if (next.role !== "toolResult" || !callIds.has(next.toolCallId)) break;
      total -= tokenCounts[end];
      end += 1;
    }
    total -= tokenCounts[i] - carrierTokens;
    kept.splice(i, end - i, ...(carrier ? [carrier] : []));
    tokenCounts.splice(i, end - i, ...(carrier ? [carrierTokens] : []));
  }

  // Phase 2: no pairs remain; drop whole messages oldest-first down to the
  // brief.
  for (let i = protectedPrefix; i < kept.length && total >= hardLimit; ) {
    total -= tokenCounts[i];
    kept.splice(i, 1);
    tokenCounts.splice(i, 1);
  }
  return kept;
}

export type RebuiltTaskCall = {
  toolCallId: string;
  delegationId: string;
  agentName: string;
  /** Definition id recorded in the row's details (`agentId`); absent on legacy rows. */
  agentId?: string;
  resume?: string;
  objective: string;
  task?: string;
  modelId?: string;
  createdAt: number;
  /** Settled status this call's `Task` row recorded, when it recorded one. */
  status?: string;
  /** Installed self-handoff checkpoint this `Task` row recorded, when any. */
  handoffCheckpoint?: unknown;
  parentDelegationId?: string;
  parentChainId?: string;
  permissionScope?: string;
  worktreeKey?: string;
  sessionWorktree?: boolean;
};
/**
 * Status a rebuilt chain carries after a restart (ADR 0279 §12). The settled
 * status is the one the settlement projection wrote onto the `Task` row. A run
 * the app closed while it still worked never settled, and reads as
 * `interrupted` rather than staying open forever. A row that records no status
 * at all — nothing this app writes does — is trusted as settled, because the
 * only alternative is to refuse every chain a partial transcript proves
 * nothing about.
 */
function chainStatusFromDetail(
  details: Record<string, unknown> | undefined,
  row: UiMessage,
): string | undefined {
  const status =
    typeof details?.status === "string" ? details.status.trim() : "";
  if (status) return status === "running" ? "interrupted" : status;
  if (row.toolStatus === "error") return "failed";
  if (row.toolStatus === "running") return "interrupted";
  return undefined;
}

/**
 * Scan persisted `Task` tool rows and group them into chains by their
 * `resume` links. Used at session launch so a restart does not lose
 * resumability (ADR 0279 §12). Every call carries the status its own `Task`
 * row recorded, so a chain rebuilt here is resumable exactly when the live
 * registry would consider it resumable.
 */
export function rebuildChainsFromTranscript(
  transcript: readonly UiMessage[],
): DelegationChain[] {
  const calls: RebuiltTaskCall[] = [];
  const callIndexByToolCallId = new Map<string, number>();
  // One pass over the transcript groups every delegate row by its direct
  // owner (`parentToolCallId`), in transcript order. Rebuilding a chain then
  // merges only its own calls' groups instead of rescanning the whole
  // transcript per chain; the groups live only for this rebuild and carry
  // each row's position so the merge restores exact transcript order.
  const rowsByParent = new Map<
    string,
    Array<{ position: number; row: UiMessage }>
  >();
  let position = 0;
  for (const row of transcript) {
    const rowPosition = position;
    position += 1;
    const parentToolCallId = row.parentToolCallId;
    if (typeof parentToolCallId === "string") {
      const owned = rowsByParent.get(parentToolCallId);
      if (owned) owned.push({ position: rowPosition, row });
      else rowsByParent.set(parentToolCallId, [{ position: rowPosition, row }]);
    }
    if (row.role !== "tool" || row.toolName !== "Task" || !row.toolCallId) {
      continue;
    }
    const args = isRecord(row.toolArgs) ? row.toolArgs : undefined;
    const details =
      isRecord(row.toolResult) && isRecord(row.toolResult.details)
        ? row.toolResult.details
        : undefined;
    const delegationId =
      typeof details?.delegationId === "string" ? details.delegationId : "";
    // A `Task` row with no delegation id never produced a delegate — the call
    // was rejected (unknown agent, empty brief) and its "result" is the tool
    // error. Such a row is not a chain and must not become one.
    if (!delegationId) continue;
    // One recorded identity for the whole rebuild (see
    // {@link persistedTaskIdentity}): the display name rows are stamped
    // with, plus the stable id when the row recorded one.
    const identity = persistedTaskIdentity(args, details);
    if (!identity) continue;
    const { agentName, agentId: recordedAgentId } = identity;
    const resume = typeof args?.resume === "string" ? args.resume.trim() : "";
    const task = typeof args?.task === "string" ? args.task.trim() : "";
    const modelId =
      typeof details?.modelId === "string" ? details.modelId : undefined;
    const parentDelegationId =
      typeof details?.parentDelegationId === "string" && details.parentDelegationId
        ? details.parentDelegationId
        : undefined;
    const parentChainId =
      typeof details?.parentChainId === "string" && details.parentChainId
        ? details.parentChainId
        : undefined;
    const permissionScope =
      details?.permissionScope === "ask" || details?.permissionScope === "accept-edits" || details?.permissionScope === "auto"
        ? details.permissionScope
        : undefined;
    const worktreeKey =
      typeof details?.worktreeKey === "string" && details.worktreeKey.trim()
        ? details.worktreeKey.trim()
        : undefined;
    const sessionWorktree = details?.sessionWorktree === true ? true : undefined;
    const call: RebuiltTaskCall = {
      toolCallId: row.toolCallId,
      delegationId,
      agentName,
      ...(recordedAgentId ? { agentId: recordedAgentId } : {}),
      ...(resume ? { resume } : {}),
      objective: taskObjectiveFromArgs(args),
      ...(task ? { task } : {}),
      ...(modelId ? { modelId } : {}),
      status: chainStatusFromDetail(details, row),
      ...(details?.handoffCheckpoint !== undefined
        ? { handoffCheckpoint: details.handoffCheckpoint }
        : {}),
      ...(parentDelegationId ? { parentDelegationId } : {}),
      ...(parentChainId ? { parentChainId } : {}),
      ...(permissionScope ? { permissionScope } : {}),
      ...(worktreeKey ? { worktreeKey } : {}),
      ...(sessionWorktree ? { sessionWorktree } : {}),
      createdAt: timestampMs(row.createdAt) || Date.now(),
    };
    // Settling a delegation rewrites its `Task` row in place, so a transcript
    // that briefly holds both the immediate and the settled copy keeps the
    // newer one and the call is never rebuilt twice.
    const seenAt = callIndexByToolCallId.get(row.toolCallId);
    if (seenAt === undefined) {
      callIndexByToolCallId.set(row.toolCallId, calls.length);
      calls.push(call);
    } else {
      // The settled copy supersedes the immediate one, but the settled
      // summary omits `agentId`: keep the id the earlier copy of this same
      // call recorded rather than losing the chain's authoritative identity.
      const previous = calls[seenAt];
      calls[seenAt] = {
        ...call,
        ...(previous.agentId && !call.agentId ? { agentId: previous.agentId } : {}),
      };
    }
  }

  const byDelegationId = new Map(calls.map((call) => [call.delegationId, call]));
  const children = new Map<string, RebuiltTaskCall[]>();
  const roots: RebuiltTaskCall[] = [];
  for (const call of calls) {
    if (!call.resume) {
      roots.push(call);
      continue;
    }
    const parent = byDelegationId.get(call.resume);
    if (!parent) {
      // A resume whose parent is gone is not a chain; skip it.
      continue;
    }
    const siblings = children.get(parent.delegationId) ?? [];
    siblings.push(call);
    children.set(parent.delegationId, siblings);
  }

  const chains: DelegationChain[] = [];
  for (const root of roots) {
    const ordered: RebuiltTaskCall[] = [];
    const walk = (call: RebuiltTaskCall) => {
      ordered.push(call);
      for (const child of children.get(call.delegationId) ?? []) {
        // A resume joins the chain only when it records the same agent: the
        // stable definition id when both copies carry one, otherwise the
        // display name both recorded. A copy of either identity that
        // contradicts the root's own recorded value excludes the child, so a
        // foreign link in the resume chain never inherits this chain's rows.
        const sameAgentById =
          root.agentId && child.agentId ? root.agentId === child.agentId : undefined;
        const sameAgentByName =
          root.agentName && child.agentName
            ? root.agentName === child.agentName
            : undefined;
        if (sameAgentById === false || sameAgentByName === false) continue;
        if (sameAgentById !== true && sameAgentByName !== true) continue;
        walk(child);
      }
    };
    walk(root);
    const toolCallIds = ordered.map((call) => call.toolCallId);
    // This chain's rows are its calls' groups merged back into transcript
    // order: the same rows, in the same order, a full-transcript
    // `selectChainRows` filter would return for this chain, without
    // rescanning the transcript once per chain.
    const groupedRows: Array<{ position: number; row: UiMessage }> = [];
    const groupedCalls = new Set<string>();
    for (const toolCallId of toolCallIds) {
      if (groupedCalls.has(toolCallId)) continue;
      groupedCalls.add(toolCallId);
      for (const owned of rowsByParent.get(toolCallId) ?? []) {
        if (owned.row.agentName === root.agentName) groupedRows.push(owned);
      }
    }
    groupedRows.sort((left, right) => left.position - right.position);
    const rows = groupedRows.map((owned) => owned.row);
    const reads = extractReadFiles(rows);
    const checkpoints = rebuiltHandoffCheckpoints(ordered);
    const latest = ordered[ordered.length - 1];
    chains.push({
      delegateSessionId: root.delegationId,
      toolCallIds,
      delegationIds: ordered.map((call) => call.delegationId),
      agentName: root.agentName,
      ...(() => {
        const agentId =
          root.agentId ?? ordered.find((call) => call.agentId)?.agentId;
        return agentId ? { agentId } : {};
      })(),
      readFiles: reads.files,
      readLineCount: reads.lineCount,
      originalTask: root.task,
      latestDelegationId: latest?.delegationId,
      latestObjective: latest?.objective ?? root.objective,
      latestModelId: latest?.modelId,
      latestStatus: latest?.status,
      lastActivityAt: latest?.createdAt ?? root.createdAt,
      ...(checkpoints.length > 0 ? { handoffCheckpoints: checkpoints } : {}),
      // The chain's parent run is the one that issued its latest call,
      // recorded on that call's own row — a chain resumed by a later
      // parent run must not keep the root call's parent generation. The
      // parent chain id is the stable link either way.
      ...(latest?.parentDelegationId ? { parentDelegationId: latest.parentDelegationId } : {}),
      ...(latest?.parentChainId ? { parentChainId: latest.parentChainId } : {}),
      ...(latest?.permissionScope ? { permissionScope: latest.permissionScope } : {}),
      ...(() => {
        const key = [...ordered].reverse().find((call) => call.worktreeKey)?.worktreeKey;
        return key ? { worktreeKey: key } : {};
      })(),
      ...(() => {
        const marked = [...ordered].reverse().find((call) => call.sessionWorktree);
        return marked ? { sessionWorktree: true } : {};
      })(),
    });
  }
  return chains;
}

/**
 * Every installed checkpoint the chain's own `Task` rows recorded, newest
 * first. One delegation installs at most one boundary per generation, and a
 * repeated call id keeps only its newest copy, so the same record can never
 * appear twice.
 */
function rebuiltHandoffCheckpoints(
  calls: readonly RebuiltTaskCall[],
): DelegationHandoffCheckpoint[] {
  const kept: DelegationHandoffCheckpoint[] = [];
  for (const call of calls) {
    if (!isDelegationHandoffCheckpoint(call.handoffCheckpoint)) continue;
    const candidate = call.handoffCheckpoint;
    const existing = kept.findIndex(
      (entry) => entry.delegationId === candidate.delegationId,
    );
    if (existing >= 0) kept.splice(existing, 1);
    kept.push(candidate);
  }
  return kept.sort((left, right) => right.generation - left.generation);
}

export function listedReadFiles(
  files: readonly string[],
  limit = MAX_RESUMABLE_LISTED_FILES,
): { files: string[]; omitted: number } {
  if (files.length <= limit) return { files: [...files], omitted: 0 };
  return { files: files.slice(0, limit), omitted: files.length - limit };
}

export function formatResumableList(chains: readonly ResumableChain[]): string {
  if (chains.length === 0) return "";
  const lines = [
    "Reusable subagent sessions (same conversation only). To continue one, pass its `resume` id on Task. Saying \"reuse\" in prose is not enough; omit `resume` to start a new session. Do not pass `model` when resuming.",
  ];
  for (const chain of chains) {
    const listed = listedReadFiles(chain.readFiles);
    const files =
      listed.files.length === 0
        ? "none recorded"
        : listed.omitted > 0
          ? `${listed.files.join(", ")} (+${listed.omitted} more)`
          : listed.files.join(", ");
    lines.push(
      `- ${chain.agentName} / ${chain.latestDelegationId}: ${chain.latestObjective || "(no label)"}`,
    );
    lines.push(`  Files read: ${files}`);
  }
  return lines.join("\n");
}
