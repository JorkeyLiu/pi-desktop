import { useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { SubagentTaskCard } from "./SubagentTaskCard";
import { PlanHistoryCard } from "./PlanHistoryCard";
import { planSubmission } from "../../../lib/plan-history";
import { GeneratedImages } from "./GeneratedImages";
import "../../../styles/generated-images.css";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { isChildRunFactsMessage } from "@pi-desktop/shared";
import { useSubagentHistory } from "../../../hooks/use-subagent-history";
import { useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { buildSubagentTranscript } from "../../../lib/subagent-transcript";
import { useOpenPreviewTarget } from "../../../hooks/use-preview-target";
import { useChatFileMenu } from "../../../hooks/use-chat-file-menu";
import { ContextMenu } from "../../../components/ContextMenu";
import { useFollowScroll } from "../../../hooks/use-follow-scroll";
import { getToolPreviewTarget } from "../../../lib/chat-links";
import { disclosureKey } from "./disclosure";
import {
  getToolAction,
  getToolDisplayName,
  getToolIdentityKey,
  getToolSummary,
  getToolSummaryKey,
  isTaskSteerTool,
  isToolPathSummary,
  isUserMcpToolName,
} from "../../../lib/tool-display";
import { ToolPathSummary } from "./ToolPathSummary";
import { isThinkingActive } from "../../../lib/turn-process";
import {
  buildToolPresentation,
  hasToolDetails,
  headerToolChips,
  runOutcome,
  toolResultPayload,
} from "../../../lib/tool-presentation";
import {
  browserActionLabelKey,
  browserActionOf,
  browserFailed,
  browserSummarySpec,
  isBrowserPluginTool,
} from "../../../lib/browser-tool-presentation";
import {
  resolveTaskSteerTarget,
  taskSteerFailed,
  taskSteerSummarySpec,
} from "../../../lib/task-steer-presentation";
import {
  subagentRunsEqual,
  type SubagentRun,
  type SubagentRunItem,
} from "../../../lib/assistant-turns";
import {
  delegationRoster,
  delegationRosterSummary,
  lifecycleKindOf,
  taskWaitLifecycle,
  waitDeliveredRoster,
  waitDeliveredSummary,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { useSubagentTaskAgents, useSubagentTaskTitles } from "../../../lib/subagent-title-provider";
import { useAppStore } from "../../../stores/app-store";
import { resolveCurrentProjectPath } from "../../../lib/session-panes";
import { Markdown } from "../../../components/Markdown";
import {
  ReviewChangeBody,
  ReviewChangeCounts,
  ReviewDiffView,
} from "../../../components/ReviewChangeCard";
import {
  editDiffFromMessage,
  reviewChangeFromMessage,
} from "../../../lib/workspace-review";
import { ToolChips, ToolDetailBlocks } from "../../../components/ToolDetails";
import {
  IconArrowDown,
  IconBot,
  IconChevronRight,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { DisclosureAnchorContext } from "../../../lib/disclosure-anchor-context";
import {
  AssistantErrorMessage,
  DisclosureCollapseRail,
  LIFECYCLE_LABEL_KEYS,
  LIFECYCLE_RUNNING_KEYS,
  PREVIEWABLE_ACTIONS,
  ThinkingRow,
  ToolActionIcon,
  WAIT_SETTLED_LABEL_KEYS,
  useAutomaticDisclosure,
  useMessageRevealRequest,
} from "./shared";
import { delegateAgentName, steerTargetDelegationId } from "./model";
import { PluginToolCard } from "./PluginToolCard";
import { SubagentTerminateRow, isSubagentTerminated } from "./SubagentTerminateRow";
import { useSlotEntryForKey } from "../../../plugins/renderer-slots/use-slots";
import { TaskTargetCluster } from "./TaskHeader";

type ToolRowProps = {
  message: UiMessage;
  /** Rows the delegate produced, when this row is a `Task` call (ADR 0062). */
  delegate?: SubagentRun;
  /** How a delegation start presents: the child's own Task row. */
  variant?: "default" | "task";
  /** The containing turn renders image results outside its process disclosure. */
  imagesInTurn?: boolean;
  /** Claims the containing activity group when this row is manually used. */
  onUserInteraction?: () => void;
  /** Live delegation statuses read from the turn's lifecycle-tool rows. */
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  /** Runtime timings read from the turn's delegation lifecycle rows. */
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

/**
 * A date for the host's weekday index (`Monday = 0`, matching its schedule
 * schema). 2024-01-01 was a Monday, so the formatter names the right day
 * without a locale-specific table of its own.
 */
function weekdayAnchor(weekday: number): Date {
  return new Date(Date.UTC(2024, 0, 1 + weekday));
}

function toolRowDelegationId(message: UiMessage): string | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const delegationId = (payload as { delegationId?: unknown }).delegationId;
  return typeof delegationId === "string" ? delegationId : undefined;
}

/**
 * Streaming updates replace one message object at a time. Regular rows only
 * depend on that message and their nested run; a Task row additionally depends
 * on the status/timing for its own delegation, not on Map identity.
 */
function toolRowPropsEqual(
  previous: ToolRowProps,
  next: ToolRowProps,
): boolean {
  if (
    previous.message !== next.message ||
    previous.variant !== next.variant ||
    previous.imagesInTurn !== next.imagesInTurn ||
    previous.onUserInteraction !== next.onUserInteraction ||
    !subagentRunsEqual(previous.delegate, next.delegate)
  ) {
    return false;
  }
  if (previous.variant !== "task") return true;
  const previousId = toolRowDelegationId(previous.message);
  const nextId = toolRowDelegationId(next.message);
  if (previousId !== nextId) return false;
  if (!previousId || !nextId) return true;
  const previousTiming = previous.delegationTimings?.get(previousId);
  const nextTiming = next.delegationTimings?.get(nextId);
  return (
    previous.delegationStatuses?.get(previousId) ===
      next.delegationStatuses?.get(nextId) &&
    previousTiming?.startedAt === nextTiming?.startedAt &&
    previousTiming?.completedAt === nextTiming?.completedAt
  );
}

/**
 * One tool call. A call of a plugin's own tool renders the card that plugin
 * registered for it (the `toolCard` slot); the host card below is its
 * fallback, and the only card for every other call. A denied row always keeps
 * the host card.
 *
 * A `Task` call that starts a delegation is not a tool row at all: it is the
 * child's own card, which states the work and opens the child's transcript
 * (<SubagentTaskCard>). The host row below therefore never has to branch on it.
 */
export const ToolRow = memo(function ToolRow(props: ToolRowProps) {
  const { message, variant } = props;
  // A call that has not executed yet has no result for a plugin's own card to
  // present, so the preparing row stays the host's one-line row.
  const cardEntry = useSlotEntryForKey(
    "toolCard",
    !variant &&
      message.toolStatus !== "denied" &&
      message.toolStatus !== "preparing"
      ? message.toolName
      : undefined,
  );
  // A recorded explicit termination is not an ordinary tool invocation: it
  // renders as its own static terminated line, with no disclosure or raw
  // arguments. A still-running, refused, or shared-turn call keeps the
  // ordinary row below.
  if (isSubagentTerminated(message)) {
    return <SubagentTerminateRow message={message} />;
  }
  if (variant === "task") return <SubagentTaskCard {...props} />;
  const proposal = planSubmission(message);
  if (proposal && message.toolStatus !== "denied") {
    return <PlanHistoryCard message={message} proposal={proposal} onUserInteraction={props.onUserInteraction} />;
  }
  const hostRow = <HostToolRow {...props} />;
  return cardEntry ? (
    <PluginToolCard key={cardEntry.id} entry={cardEntry} message={message} fallback={hostRow} />
  ) : (
    hostRow
  );
}, toolRowPropsEqual);

function HostToolRow({
  message,
  delegate,
  imagesInTurn = false,
  onUserInteraction,
  delegationTimings,
}: ToolRowProps) {
  const { t, i18n } = useTranslation();
  // Schedule rows name their weekly days in the session language: the host
  // numbers them from Monday = 0, and a bare index is not a schedule a reader
  // can picture. `2024-01-01` is a Monday, so it anchors the mapping.
  const weekdayNames = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        weekday: "short",
        timeZone: "UTC",
      }),
    [i18n.language],
  );
  const detailsId = useId();
  // The row shows a file name; the whole path is its description, so a reader
  // who needs the directory hears it without it taking the hint's line.
  const pathId = useId();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const root = useAppStore((s) =>
    localToolsAllowed ? (resolveCurrentProjectPath(s) ?? undefined) : undefined,
  );
  // The tasks this row reports on are named by the conversation, not by this
  // row's own part: a delegation's description lives on the `Task` call that
  // started it, which may sit in a different activity part.
  const conversationTitles = useSubagentTaskTitles();
  const conversationAgents = useSubagentTaskAgents();
  const openTarget = useOpenPreviewTarget();
  const { fileMenu, openFileMenu, closeFileMenu } = useChatFileMenu();
  const status = message.toolStatus;
  // The model has named this call but its arguments are not necessarily done:
  // nothing has run, so the row shows the call's identity only — its icon and
  // its localized name — and no summary, chips, caret, or status text. The row
  // is replaced in place by the executing row (see <ToolRow>). It breathes only
  // while the arguments are still being written; once they are complete the
  // same identity row waits, still claiming no outcome, until execution starts.
  const preparing = status === "preparing";
  const pulsing = preparing && message.toolArgsComplete !== true;
  const action = getToolAction(message.toolName);
 // Whether this row is the shipped Browser plugin tool, which owns its own
 // identity, summary and failure state below.
 const isBrowserTool = isBrowserPluginTool(message.toolName);
  // A numeric exit code means Bash returned normally; only invocation errors
  // without a normal exit, or explicit error payloads, mark the row as failed.
  const run = action === "run" ? runOutcome(message) : null;
 // A browser call that answered with a failure payload reads as failed even
 // when the runtime left `toolStatus` at success: it delivered no page, tree,
 // shot or value.
 const browserFailedCall = isBrowserTool && browserFailed(message);
  // A steer failure payload outranks a stale success status the same way a
  // browser failure does: the row failed when the call delivered no guidance.
  const steerFailedCall = isTaskSteerTool(message.toolName) && taskSteerFailed(message);
  const failed = run ? run === "failed" : browserFailedCall || steerFailedCall || status === "error";
  // A delivered steer states `Sent`: the send action the row reports, never a
  // claim about consumption. A failed steer keeps the error wording below.
  const steerSent =
    isTaskSteerTool(message.toolName) &&
    !steerFailedCall &&
    !preparing &&
    status !== "running" &&
    status !== "denied";
  // A tool call never opens itself — except a checklist, which is the work the
  // user is watching live, and whose own body is what shows that progress.
  // A failed checklist is the exception to that exception: its body is the
  // validation error, not the live work, so it stays collapsed until asked.
  // That default is a derived default: once the user collapses the row, their
  // choice is what survives, so a streaming update never reopens it.
  const revealRequest = useMessageRevealRequest(message.id);
  const disclosure = useAutomaticDisclosure(
    action === "todo" && runOutcome(message) !== "failed",
    revealRequest,
    disclosureKey("tool", message.id),
  );
  const { open, toggle: toggleDisclosure, collapse: collapseDisclosure } = disclosure;
  const titleRef = disclosure.titleRef;
  const toggleRow = useCallback(() => {
    onUserInteraction?.();
    toggleDisclosure();
  }, [onUserInteraction, toggleDisclosure]);
  const collapseRow = useCallback(() => {
    onUserInteraction?.();
    collapseDisclosure();
  }, [collapseDisclosure, onUserInteraction]);
  // The shipped Browser plugin reads its own summary: a finished call names
  // its result, a running call the arguments it was issued with — never ids,
  // scripts or typed text. Every other tool keeps its own summary rule.
  const browserSpec = isBrowserTool
    ? browserSummarySpec(message.toolArgs, toolResultPayload(message), message.toolStatus)
    : null;
  // A steer row names the guidance text it carries, bounded to a single line;
  // routing ids never reach the head.
  const steerText = !browserSpec && isTaskSteerTool(message.toolName) ? taskSteerSummarySpec(message.toolArgs).text : "";
  // The collapsed head states the target: the delegation title when the
  // conversation resolves it, else the call's own description as the honest
  // unknown-target fallback. The raw routing id never reaches either.
  const steerTarget =
    isTaskSteerTool(message.toolName) && message.toolStatus !== "preparing"
      ? resolveTaskSteerTarget(message, conversationTitles)
      : "";
  const steerAgent =
    isTaskSteerTool(message.toolName) && message.toolStatus !== "preparing"
      ? (conversationAgents?.get(steerTargetDelegationId(message)) ?? "")
      : "";
  // A steer that resolved its target reuses the delivered-wait header: the
  // left summary is the plain recorded agent (the wait's roster slot), and the
  // target title moves to the shared right tile. Without a resolved target
  // the row keeps its guidance-text fallback, never the routing id.
  const steerTargeted = steerTarget !== "";
  const steerSummary = steerTargeted ? steerAgent || steerText : steerTarget || steerText;
  const argSummary = browserSpec ? browserSpec.text : steerSummary || getToolSummary(message.toolName, message.toolArgs);
  // A path stays whole in `title`, in the copy menu and in its preview target;
  // only what the row prints omits its middle.
  const summaryIsPath = browserSpec ? browserSpec.path : isToolPathSummary(message.toolName, message.toolArgs);
  const summaryIsCode = browserSpec ? false : getToolSummaryKey(message.toolName, message.toolArgs) === "command";
  // A mutation carries its own evidence (D192): a durable workspace review
  // record, or the per-call preview scratch and approved external edits
  // carry. The row ends with its +a/−d and hosts the diff, so the transcript
  // never grows a second collapsed row naming the same file. Rollback stays
  // owned by the durable workspace record; the preview never confers it.
  const review = reviewChangeFromMessage(message);
  const editPreview = editDiffFromMessage(message);
  const evidence = review ?? editPreview;
  // The Browser plugin tool answers with page state, not workspace files: its
  // URL and path arguments never preview-open, so a `fetch` classification
  // must not hand it a file or link target.
  const previewTarget = isBrowserTool
    ? null
    : PREVIEWABLE_ACTIONS.has(action)
      ? getToolPreviewTarget(message.toolArgs, root)
      : null;
  // A run row keeps its command in the head and only its output in the body.
  const runHead = action === "run";
  // A delegation is always expandable: its brief, report and the delegate's
  // own rows all live in the body.
  const hasDetails =
    !preparing &&
    (hasToolDetails(message) ||
      Boolean(delegate) ||
      isChildRunFactsMessage(message) ||
      Boolean(review) ||
      Boolean(editPreview));
  // The head states counts, never the directory: `headerToolChips` drops the
  // scratch/external roots the payload still carries.
  const chips = headerToolChips(message);
  // A lifecycle row (ADR 0089) is about subagents, so it is presented as one:
  // the agent names it reports on replace the bare delegation ids it was
  // called with; the roster summarizes who was checked. The badge colours
  // only this call's own status, never the delegates' states. A settled
  // `TaskWait` names its own outcome from backend-owned wait fields
  // (`details.status`/`wakeReason`): only a `completed` wait delivered
  // results; a `wakeup` wait is either an interim progress checkpoint on
  // still-running delegates or a neutral return, never a result. A `stopped` wait reports no delivery and reuses
  // the settled lifecycle wording, as does the row left by the main stop path.
  const lifecycle = action === "delegate" ? lifecycleKindOf(message) : null;
  const bareName = (message.toolName ?? "").split(/[._-]/).at(-1)?.toLowerCase();
  const identityKey =
    bareName === "taskwait"
      ? "chat.toolIdentityTaskWait"
      : bareName === "tasklist"
        ? "chat.toolIdentityTaskList"
        : bareName === "taskstop"
          ? "chat.toolIdentityTaskStop"
          : getToolIdentityKey(message.toolName);
  const formattedName = getToolDisplayName(message.toolName);
  // The shipped Browser plugin reads as its catalog word plus its own action
  // (`Browser · Open page`); any other action keeps the bare word rather than
  // a misleading label, and every other tool keeps its own identity rule.
  const browserActionKey = isBrowserTool ? browserActionLabelKey(browserActionOf(message.toolArgs)) : null;
  const browserName = isBrowserTool
    ? browserActionKey
      ? `${t("chat.toolBrowser")} · ${t(browserActionKey)}`
      : t("chat.toolBrowser")
    : null;
  const rawName = browserName ?? (identityKey ? t(identityKey) : formattedName || t("chat.tool"));
  const roster = lifecycle ? delegationRoster(message) : [];
  const rosterSummary = lifecycle ? delegationRosterSummary(roster) : "";
  // Only a `TaskWait` carries a backend-owned wait lifecycle. `TaskList` is a
  // roster check and always uses its own settled label.
  const waitLifecycle = lifecycle === "wait" ? taskWaitLifecycle(message) : null;
  // A settled wait names its backend-owned outcome (results arrived or
  // interrupted). A `TaskWait` that woke on progress, timed out, or whose
  // targets were all stopped has no result to claim: the call returned, so the
  // row must not keep saying it is waiting; all these fall back to the settled
  // lifecycle verb below, exactly as the row left by the main stop path does.
  // `TaskStop` and `TaskList` have no wait lifecycle and keep their own labels.
  const waitLabelKey =
    waitLifecycle?.kind === "completed"
      ? WAIT_SETTLED_LABEL_KEYS.completed
      : waitLifecycle?.kind === "interrupted"
        ? WAIT_SETTLED_LABEL_KEYS.interrupted
        : null;
   // A completed `TaskWait` keeps its four slots: the fixed identity, the full
   // roster agent summary the call was issued with, the delivered tasks' own
   // titles in place of the roster count chip, and the delivered outcome
   // (D268). The second slot never changes: it still names every delegate the
   // call waited on, including one that is still running. Only the third slot
   // is replaced — what a convergence call owes the reader is which work came
   // back. Every other lifecycle state — a progress checkpoint, a neutral
   // wakeup, an interruption, a stopped wait, a `TaskList` or `TaskStop` check
   // — keeps the roster summary and its count, because it reports on work that
   // has not delivered anything yet.
   const deliveredRoster =
     lifecycle === "wait" && waitLifecycle?.kind === "completed"
       ? waitDeliveredRoster(message)
       : null;
   const deliveredSummary = deliveredRoster
     ? waitDeliveredSummary(deliveredRoster, conversationTitles)
     : "";
  // History stays inspectable: a row that settles on an outcome label keeps that
  // outcome in the tooltip beside the roster, so repeated waits on the same live
  // delegation read as one ongoing state without losing what each row did. A
  // settled `TaskWait` that woke on progress has no outcome label to add, so it
  // carries no wait tooltip.
   const waitTitle = waitLabelKey
     ? [t(waitLabelKey), rosterSummary].filter(Boolean).join(" · ")
     : undefined;
  const isSteer = isTaskSteerTool(message.toolName);
  const agentName =
    action === "delegate" && !lifecycle
      ? isSteer
        ? (conversationAgents?.get(steerTargetDelegationId(message)) ?? "")
        : delegateAgentName(message, delegate)
      : "";
  // The delegate's last answer row is its report, so the body must not print
  // the same text a second time.
  // A facts-projected `Task` row carries facts exactly when cold child rows
  // were omitted for THIS call. Any such facts make the inline body hydrate
  // the delegate's own scoped history on expand — including a mixed run that
  // kept structural rows inline, whose omitted steps are otherwise
  // unreachable — and its credited answer hides the duplicated report text.
  // The answer read is the canonical run property (folded across the whole
  // resume chain by the collector); this row's own facts are only the
  // run-less fallback.
  const factsRun = isChildRunFactsMessage(message);
  const nestedReport =
    delegate?.items.some((item) => item.kind === "answer") ||
    delegate?.hasAnswer === true ||
    (factsRun && message.childRunFacts!.hasAnswer);
  // Keep mounted output and its reading position while an ancestor is folded,
  // but defer formatting hidden streaming updates until it becomes visible.
  const presentation = useRef<{
    message: UiMessage;
    nestedReport: boolean | undefined;
    language: string;
    blocks: ReturnType<typeof buildToolPresentation>;
  } | null>(null);
  if (open && hasDetails && disclosure.parentVisible &&
    (presentation.current?.message !== message ||
      presentation.current?.nestedReport !== nestedReport ||
      presentation.current?.language !== i18n.language)) {
    presentation.current = {
      message,
      nestedReport,
      language: i18n.language,
      blocks: buildToolPresentation(message, {
        hideSummaryArg: true,
        weekdayName: (weekday) => weekdayNames.format(weekdayAnchor(weekday)),
        // A failed call with nothing recorded still opens on a sentence that
        // says so; presentation is label-free, so the wording is the renderer's.
        failureNote: (outcome) =>
          t(
            outcome === "denied"
              ? "chat.toolDeniedNoDetail"
              : "chat.toolFailedNoDetail",
        ),
        // A steer row keeps the head the row already renders: identity, agent
        // badge, target title and status below. The expanded body owns only
        // the guidance text, so no target travels through the options.
        ...(nestedReport ? { hideDelegateReport: true } : {}),
      }),
    };
  }
  const blocks = open && hasDetails ? presentation.current?.blocks : null;
  const runLabel =
    run === "running"
      ? t("chat.running")
      : run === "failed"
        ? t("chat.toolFailed")
        : run === "denied"
          ? t("chat.toolDenied")
          : run === "ok"
            ? t("chat.toolCompleted")
            : "";
   // A lifecycle row never falls back to its arguments: while it is still
   // running it has no roster yet, and `delegationIds` would otherwise reach the
   // head as a JSON blob of UUIDs (D268). A completed `TaskWait` still reads
   // that roster line here: the delivered tasks' own titles replace the count
   // chip beside the status, never this summary. An unrecognized tool with
   // nothing to summarize falls back to its own display name, which the head
   // has just printed — a row must not read "Subagent Handoff Subagent
   // Handoff". Only that self-repeat is dropped; every argument-derived
   // summary stays as it was.
   const summary = lifecycle
     ? rosterSummary
     : argSummary === formattedName
       ? ""
       : argSummary;
  // A delegate control row states its own wait state on the right: which kind
  // of check it is making while it runs, the backend-owned outcome once it
  // settles. Its name stays the fixed tool identity.
  const lifecycleLabel = lifecycle
    ? status === "running"
      ? t(LIFECYCLE_RUNNING_KEYS[lifecycle])
      : t(waitLabelKey ?? LIFECYCLE_LABEL_KEYS[lifecycle])
    : null;
  // A browser failure payload outranks a stale success status, but a denial
  // keeps its own wording: the row states `Denied`, not `Failed`.
  const statusLabel =
    lifecycleLabel ??
    (run
      ? runLabel
      : status === "running"
        ? t("chat.running")
        : status === "denied"
          ? t("chat.toolDenied")
          : status === "error" || browserFailedCall || steerFailedCall
            ? t("chat.toolFailed")
            : steerSent
              ? t("chat.toolSent")
              : t("chat.toolCompleted"));

  // Auto-scroll the nested `.tool-row-content` containers to their bottom
  // while the tool is still running. These elements have `max-height: 260px`
  // and `overflow: auto`, creating a nested scroll area that the transcript-
  // level follow scroll cannot reach once the height cap is hit. Only scroll
  // when the container is already near the bottom so a manual scroll-up by
  // the user is not overridden.
  useLayoutEffect(() => {
    if (status !== "running" || !open) return;
    const body = disclosure.bodyRef.current;
    if (!body) return;
    const containers = body.querySelectorAll<HTMLElement>(".tool-row-content");
    for (const el of containers) {
      const nearBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      if (nearBottom) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [status, open, message, disclosure.bodyRef]);


  // Preparing is a nonvisual state: while the arguments stream the row shows
  // no status wording at all, but a screen reader still hears a localized
  // running state instead of a stale "completed".
  const accessibleStatus = preparing ? t("chat.running") : statusLabel;
  const statusTone =
    run === "running" || (!run && status === "running")
      ? "is-running"
      : failed
        ? "is-error"
        : run === "denied" || (!run && status === "denied")
          ? "is-denied"
          : "is-done";
  const caret = hasDetails ? <IconChevronRight size={12} /> : null;
  // Lifecycle is stated once, at the row's right edge: a live row spins, a
  // settled row names its state. The identity on the left never changes with
  // it, so a reader can tell which tool ran without reading its status. A
  // delegate control row names its wait even while it runs, because which
  // check is in flight is the whole content of that row.
  const statusBadge = preparing ? null :
    !runHead && !lifecycle && status === "running" ? (
      <span className="tool-spinner" aria-label={t("chat.running")} />
    ) : runHead || lifecycle || status === "error" || status === "denied" || browserFailedCall || steerFailedCall || steerSent ? (
      <span className={`tool-row-state ${statusTone}`} role="status" aria-live="polite">
        <span className="tool-row-state-dot" aria-hidden />
        {statusLabel}
      </span>
    ) : null;

  return (
    <div
      className={`tool-row ${
        open ? "open" : ""
      }${pulsing ? " is-preparing" : ""} status-${run === "failed" || browserFailedCall ? "error" : status || "success"}`}
      role="region"
      data-message-id={message.id}
      data-tool-name={message.toolName ?? ""}
      aria-busy={preparing ? true : undefined}
      aria-label={`${t("chat.toolCall")}: ${rawName}${agentName || steerAgent ? `, ${agentName || steerAgent}` : ""}${accessibleStatus ? `, ${accessibleStatus}` : ""}`}
    >
        <div className={`tool-row-head${runHead ? " is-run" : ""}`}>
          <button
            ref={titleRef}
            className="tool-row-header"
            aria-expanded={open}
            aria-controls={hasDetails ? detailsId : undefined}
            aria-describedby={summaryIsPath && summary ? pathId : undefined}
            disabled={!hasDetails}
            title={preparing ? undefined : summary || rawName}
            onClick={() => hasDetails && toggleRow()}
          >
             <span
               className={`tool-row-icon${action === "delegate" ? " is-subagent" : ""}${isUserMcpToolName(message.toolName) ? " is-user-mcp" : ""}`}
             >
              <ToolActionIcon action={action} />
            </span>
            <span className="tool-row-name" title={waitTitle}>
              {rawName}
            </span>
            {!steerTargeted && (agentName || steerAgent) ? (
              <span className="tool-row-agent" title={t("chat.subagentAgent")}>
                {agentName || steerAgent}
              </span>
            ) : null}
            {!preparing && summary ? (
              summaryIsPath ? (
                // The layout span keeps the row's alignment and ellipsis; only
                // the rendered file name inside it preview-opens, so the blank
                // flex area and every other header cell still toggle the row.
                // The whole path stays the file name's own hover text, and the
                // file menu and preview target keep the untouched value.
                <span className="tool-row-summary is-path">
                  <span
                    className={`tool-row-file-name${previewTarget && localToolsAllowed ? " linked" : ""}`}
                    title={summary}
                    onClick={
                      previewTarget && localToolsAllowed
                        ? (e) => {
                            e.stopPropagation();
                            openTarget(previewTarget);
                          }
                        : undefined
                    }
                    onContextMenu={
                      localToolsAllowed && previewTarget?.kind === "file"
                        ? (event) => openFileMenu(event, { path: previewTarget.path })
                        : undefined
                    }
                  >
                    <ToolPathSummary path={summary} />
                  </span>
                </span>
              ) : (
                <span
                  className={`tool-row-summary${summaryIsCode ? " is-code" : ""}${previewTarget && localToolsAllowed ? " linked" : ""}`}
                  title={summary}
                  onClick={
                    previewTarget && localToolsAllowed
                      ? (e) => {
                          e.stopPropagation();
                          openTarget(previewTarget);
                        }
                      : undefined
                  }
                  onContextMenu={
                    localToolsAllowed && previewTarget?.kind === "file"
                      ? (event) => openFileMenu(event, { path: previewTarget.path })
                      : undefined
                  }
                >
                  {summary}
                </span>
              )
            ) : null}
            <ToolChips chips={chips} />
            {evidence ? <ReviewChangeCounts change={evidence} /> : null}
             {deliveredRoster ? (
               deliveredSummary ? (
                 <TaskTargetCluster title={deliveredSummary}>{statusBadge}</TaskTargetCluster>
               ) : (
                 statusBadge
               )
             ) : steerTargeted ? (
               <TaskTargetCluster title={steerTarget}>{statusBadge}</TaskTargetCluster>
             ) : lifecycle && roster.length > 0 ? (
               <span className="tool-row-lifecycle">
                 <span className="tool-row-agent is-count">
                   {t("chat.subagentCount", { count: roster.length })}
                 </span>
                 {statusBadge}
               </span>
             ) : (
               statusBadge
             )}
            {caret ? (
              <span className="tool-row-caret" aria-hidden="true">
                {caret}
              </span>
            ) : null}
          </button>
        </div>
      {summaryIsPath && summary ? (
        // Outside the header button on purpose: it describes the row without
        // joining the name that button is read by.
        <span id={pathId} className="sr-only">
          {summary}
        </span>
      ) : null}
      {open && (Boolean(blocks && blocks.length > 0) || Boolean(evidence)) ? (
        <div className="tool-row-body" id={detailsId} ref={disclosure.bodyRef} {...disclosure.bodyEvents}>
          <DisclosureCollapseRail
            label={t("chat.collapseToolOutput")}
            onCollapse={collapseRow}
          />
          {blocks && blocks.length > 0 ? (
            <ToolDetailBlocks blocks={blocks} plain={runHead} streaming={status === "running"} />
          ) : null}
          {review ? (
            <div className="tool-row-review">
              <ReviewChangeBody message={message} />
            </div>
          ) : editPreview ? (
            <div className="tool-row-review">
              <ReviewDiffView
                hunks={editPreview.hunks}
                binary={editPreview.binary}
                truncated={editPreview.truncated}
                reason={editPreview.reason}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {!imagesInTurn && <GeneratedImages message={message} />}
      {open && (delegate || factsRun) ? (
        factsRun ? (
          <SubagentFactsRunRows
            message={message}
            agentName={agentName}
            retainedRun={delegate}
            onCollapse={collapseRow}
          />
        ) : delegate ? (
          <SubagentRunRows
            run={delegate}
            agentName={agentName}
            onCollapse={collapseRow}
          />
        ) : null
      ) : null}
      <ContextMenu state={fileMenu} onClose={closeFileMenu} />
    </div>
  );
}

/**
 * Earlier wait checkpoints folded into one ongoing state, still reachable.
 *
 * Repeated Program wait checkpoints on the same live delegation are suppressed
 * as separate top-level rows so the active interval reads as one state. They
 * are not deleted: this small disclosure keeps every earlier checkpoint one
 * click away, with each row's own outcome label and payload intact.
 */
export const FoldedWaitCheckpoints = memo(function FoldedWaitCheckpoints({
  messages,
  onUserInteraction,
}: {
  messages: readonly UiMessage[];
  onUserInteraction?: () => void;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const disclosure = useAutomaticDisclosure(
    false,
    undefined,
    disclosureKey("folded-waits", messages[0]?.id ?? ""),
  );
  const { open, toggle: toggleDisclosure, collapse: collapseDisclosure } = disclosure;
  if (messages.length === 0) return null;
  const toggle = () => {
    onUserInteraction?.();
    toggleDisclosure();
  };
  return (
    <div
      className={`tool-row folded-waits ${open ? "open" : ""}`}
      role="region"
      aria-label={t("chat.showEarlierMessages")}
    >
      <div className="tool-row-head">
        <button
          ref={disclosure.titleRef}
          className="tool-row-header"
          aria-expanded={open}
          aria-controls={detailsId}
          title={t("chat.showEarlierMessages")}
          onClick={toggle}
        >
          <span className="tool-row-icon" aria-hidden>
            <IconBot size={15} />
          </span>
          <span className="tool-row-name">
            {t("chat.processingSteps", { count: messages.length })}
          </span>
          <span className="tool-row-caret" aria-hidden>
            <IconChevronRight size={12} />
          </span>
        </button>
      </div>
      {open ? (
        <div className="tool-row-body" id={detailsId} ref={disclosure.bodyRef} {...disclosure.bodyEvents}>
          <DisclosureCollapseRail
            label={t("chat.collapseDetails")}
            onCollapse={() => {
              onUserInteraction?.();
              collapseDisclosure();
            }}
          />
          {messages.map((message) => (
            <ToolRow key={message.id} message={message} />
          ))}
        </div>
      ) : null}
    </div>
  );
});

/**
 * What a delegate did, nested under the `Task` call that spawned it.
 *
 * The rows are the delegate's context, not the parent's, so they are visibly
 * one level in and stay collapsed with the call. Only one level is possible: a
 * delegate has no `Task` tool of its own (ADR 0062).
 */
export const SubagentRunRows = memo(function SubagentRunRows({
  run,
  agentName,
  onCollapse,
  scrollable = true,
  variant = "inline",
}: {
  run: SubagentRun;
  agentName: string;
  onCollapse?: () => void;
  /** Side-panel mode lets the parent panel own the only scrollbar. */
  scrollable?: boolean;
  /** Dock headings are section labels; inline headings name the delegate. */
  variant?: "inline" | "dock";
}) {
  const { t } = useTranslation();
  const headingId = useId();
  if (run.items.length === 0) return null;
  const dock = variant === "dock";
  return (
    <div className={dock ? "subagent-run is-dock" : "subagent-run"}>
      {onCollapse ? (
        <DisclosureCollapseRail
          label={t("chat.collapseDetails")}
          onCollapse={onCollapse}
        />
      ) : null}
      <div
        className={dock ? "subagent-run-heading is-dock" : "subagent-run-heading"}
        id={headingId}
      >
        {dock ? null : <IconBot size={13} aria-hidden />}
        <span>
          {dock
            ? t("chat.subagentProcess")
            : agentName
              ? t("chat.subagentWork", { agent: agentName })
              : t("chat.subagentWorkUnnamed")}
        </span>
        <span className="subagent-run-count">
          {t("chat.processingSteps", { count: run.items.length })}
        </span>
      </div>
      <SubagentRunFollow
        headingId={headingId}
        items={run.items}
        scrollable={scrollable}
      />
    </div>
  );
});

/**
 * Inline expansion for a facts-projected `Task` row: the cold child rows were
 * omitted from the main read, so expanding hydrates the delegate's own scoped
 * history (the same entry the subagent tab reads) and draws its real run
 * items. Mounted only while expanded, so a collapsed card never fetches; the
 * hydrated rows stay in the subagent-history entry and never merge back into
 * the main transcript. Paging is explicit: the loaded window is never
 * presented as the whole run while older/newer pages remain.
 */
export const SubagentFactsRunRows = memo(function SubagentFactsRunRows({
  message,
  agentName,
  retainedRun,
  onCollapse,
}: {
  message: UiMessage;
  agentName: string;
  /**
   * The inline rows the main read kept for this call (a mixed run's
   * structural rows). They stay on screen while the scoped history loads;
   * once hydrated pages exist they replace — never concat with — the
   * retained rows, so no step renders twice.
   */
  retainedRun?: SubagentRun;
  onCollapse?: () => void;
}) {
  const { t } = useTranslation();
  // The pane that owns this row, not whichever session is active: retained
  // panes stay mounted (inert) across a switch, so keying on global active
  // would query this call's chain under the newly active session. Outside
  // a pane (the subagent panel folds its rows under the active session)
  // the active session is the owner, as in useMessageImageViewer.
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId) ?? "";
  const tabKey = toolRowDelegationId(message) || message.toolCallId || message.id;
  const history = useSubagentHistory(sessionId, tabKey);
  const run = useMemo<SubagentRun | undefined>(() => {
    const transcript = buildSubagentTranscript(history.transcriptMessages, tabKey);
    if (!transcript) return undefined;
    const items = transcript.turns.flatMap((turn) => turn.rows);
    return items.length > 0 ? { items, agentName: transcript.agentName } : undefined;
  }, [history.transcriptMessages, tabKey]);
  const headingId = useId();
  const visibleRun = run ?? ((retainedRun?.items.length ?? 0) > 0 ? retainedRun : undefined);
  return (
    <div className="subagent-run">
      {onCollapse ? (
        <DisclosureCollapseRail label={t("chat.collapseDetails")} onCollapse={onCollapse} />
      ) : null}
      <div className="subagent-run-heading" id={headingId}>
        <IconBot size={13} aria-hidden />
        <span>
          {agentName
            ? t("chat.subagentWork", { agent: agentName })
            : t("chat.subagentWorkUnnamed")}
        </span>
        {visibleRun ? (
          <span className="subagent-run-count">
            {t("chat.processingSteps", { count: visibleRun.items.length })}
          </span>
        ) : null}
      </div>
      <div className="subagent-run-facts-actions">
        {history.hasMoreBefore ? (
          <button type="button" className="subagent-run-page" onClick={history.loadOlder}>
            {history.refreshing ? t("chat.loadingEarlierMessages") : t("chat.showEarlierMessages")}
          </button>
        ) : null}
        {history.hasMoreAfter ? (
          <button type="button" className="subagent-run-page" onClick={history.loadNewer}>
            {history.refreshing ? t("chat.loadingLaterMessages") : t("chat.showLaterMessages")}
          </button>
        ) : null}
      </div>
      {visibleRun ? (
        <SubagentRunFollow headingId={headingId} items={visibleRun.items} />
      ) : null}
      {history.status === "error" ? (
        <div className="subagent-run-facts-status" role="alert">
          <span>{t("chat.subagentHistoryFailed")}</span>
          <button type="button" className="subagent-run-page" onClick={history.retry}>
            {t("chat.subagentHistoryRetry")}
          </button>
        </div>
      ) : !visibleRun && history.status === "loading" ? (
        <div className="subagent-run-facts-status">{t("chat.loadingSession")}</div>
      ) : null}
    </div>
  );
});

/**
 * Nested follow-scroll for one expanded delegate (D302). Mounted only once
 * the run has rows, so the first layout pins to the latest output instead of
 * to an empty scroller.
 */
function SubagentRunFollow({
  headingId,
  items,
  scrollable = true,
}: {
  headingId: string;
  items: SubagentRunItem[];
  scrollable?: boolean;
}) {
  const { t } = useTranslation();
  const {
    scrollRef,
    contentRef,
    showJump,
    handleScroll,
    jumpToLatest,
    scheduleFollowScroll,
    disclosureAnchorNotifier,
  } = useFollowScroll();

  useLayoutEffect(() => {
    if (!scrollable) return;
    scheduleFollowScroll();
  }, [items, scheduleFollowScroll, scrollable]);

  return (
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
      <div className="subagent-run-follow">
        {/* The rows scroll inside the run rather than growing the transcript
          * (D271). Follow sticks to the latest output while pinned (D302).
          * Labelled and focusable so a keyboard reader can reach the scroll
          * area the pointer can already use. */}
        <div
          ref={scrollRef}
          data-scroll-owner="follow"
          className={`subagent-run-rows${scrollable ? "" : " is-panel-flow"}`}
          role="group"
          tabIndex={scrollable ? 0 : undefined}
          aria-labelledby={headingId}
          onScroll={scrollable ? handleScroll : undefined}
        >
          <div ref={contentRef}>
            {items.map((item) =>
              item.kind === "tool" ? (
                <ToolRow key={item.message.id} message={item.message} />
              ) : item.kind === "thinking" ? (
                <ThinkingRow
                  key={`thinking-${item.message.id}`}
                  message={item.message}
                  streaming={isThinkingActive(item.message, true)}
                />
              ) : item.kind === "steering-user" ? (
                <div
                  className="subagent-steering-user"
                  data-message-id={item.message.id}
                  key={`steering-${item.message.id}`}
                >
                  {item.message.content ? (
                    <div className="prose-chat selectable">
                      <Markdown source={item.message.content} />
                    </div>
                  ) : null}
                  {item.message.error ? (
                    <AssistantErrorMessage message={item.message} />
                  ) : null}
                </div>
              ) : (
                <div
                  className="subagent-answer"
                  data-message-id={item.message.id}
                  key={`answer-${item.message.id}`}
                >
                  {item.message.content ? (
                    <div className="prose-chat">
                      <Markdown source={item.message.content} />
                    </div>
                  ) : null}
                  {item.message.error ? (
                    <AssistantErrorMessage message={item.message} />
                  ) : null}
                </div>
              ),
            )}
          </div>
        </div>
        {scrollable && showJump ? (
          <TooltipButton
            type="button"
            className="jump-latest-btn"
            ariaLabel={t("chat.scrollToBottom")}
            tooltip={t("chat.scrollToBottom")}
            onClick={jumpToLatest}
          >
            <IconArrowDown size={14} />
          </TooltipButton>
        ) : null}
      </div>
    </DisclosureAnchorContext.Provider>
  );
}

/** The task text sent to the delegate, shown as the conversation-like body. */
