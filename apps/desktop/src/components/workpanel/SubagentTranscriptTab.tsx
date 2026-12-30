import { toolResultPayload } from "../../lib/tool-presentation";
import { SubagentStopButton } from "../../features/chat/transcript/SubagentStopButton";
import {
  collectDelegationStatuses,
  collectExplicitTerminalOutcomes,
  collectDelegationTimings,
  subagentOutcome,
  type SubagentOutcome,
} from "../../lib/subagent-topology";
import { subagentTranscriptIndex } from "../../lib/subagent-index";
import {
  formatThroughputRate,
  throughputPerSecond,
} from "../../lib/generation-throughput";
import { subagentChainLatestDelegationId } from "../../lib/subagent-chain";
import {
  beginNewerBoundaryRead,
  canArmNewerBoundary,
  discardNewerBoundaryRead,
  endNewerBoundaryRead,
  initialNewerBoundaryState,
  resetNewerBoundaryIdentity,
  settleNewerBoundaryRead,
} from "../../lib/subagent-newer-boundary";
import {
  isHistoryRevealPosition,
  isLaterRevealPosition,
  isReaderForwardReach,
  isRecentScrollGesture,
  transcriptHasLayout,
} from "../../lib/transcript-scroll";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type UIEventHandler,
  type WheelEventHandler,
} from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../../stores/app-store";
import { useFollowScroll } from "../../hooks/use-follow-scroll";
import { useTranscriptSearchFocus } from "../../hooks/use-transcript-search-focus";
import { useSubagentHistory } from "../../hooks/use-subagent-history";
import { IconArrowDown, IconBot, IconImage } from "../icons";
import { TooltipButton } from "../ui";
import { DisclosureAnchorContext } from "../../lib/disclosure-anchor-context";
import { TranscriptDisclosureProvider } from "../../features/chat/transcript/disclosure";
import { SubagentTitleProvider } from "../../lib/subagent-title-provider";
import {
  buildSubagentTranscript,
  subagentLatestReplyStartedAt,
} from "../../lib/subagent-transcript";
import { handoffCheckpoint } from "../../features/chat/transcript/SubagentHandoffCheckpoint";
import { HandoffActivityList } from "../../features/chat/transcript/HandoffActivity";
import {
  delegateHandoffActivities,
  runtimeHandoffCheckpoints,
  type RuntimeHandoffCheckpointView,
} from "../../lib/handoff-visibility";
import { WorkingIndicator } from "../../features/chat/transcript/ActivityGroup";
import { SubagentTranscriptRows, isSubagentUnitVisible } from "../../features/chat/transcript/SubagentTranscriptRows";
import { resolveThinkingDisplayMode } from "../../lib/turn-process";
import {
  useSubagentPaneVisible,
  useSubagentRowWindow,
} from "../../features/chat/transcript/hooks/use-subagent-row-hydration";
import {
  buildSubagentTranscriptUnits,
  liveActivityStripUnits,
  stabilizeSubagentTranscriptUnits,
  type SubagentRowUnit,
  type SubagentTranscriptUnit,
} from "../../lib/subagent-hydration";
import { delegateModelId, delegateThinkingLevel } from "../../features/chat/transcript/model";
import { ComposerInput } from "../../features/chat/composer/ComposerInput";
import { ComposerShell } from "../../features/chat/composer/ComposerShell";
import { useComposerAutosize } from "../../features/chat/composer/hooks/useComposerAutosize";
import { useSubagentComposerController } from "../../features/chat/composer/hooks/useSubagentComposerController";
import { ComposerImageStrip } from "../../features/chat/composer/ComposerImageStrip";
import {
  ComposerSendButton,
  composerPrimaryAction,
} from "../../features/chat/composer/ComposerPrimaryAction";
import { shouldShowSubagentContinue } from "../../lib/subagent-actions";
import { subagentChainInstantiated } from "../../lib/subagent-chain";
import {
  executingAuthorityFromStatus,
  resolveDelegationOutcome,
} from "../../lib/subagent-execution-view";
import { formatCompactTokens, formatCount } from "../../lib/subagent-ui-metrics";
import { useChatSessionCapability } from "../../hooks/use-chat-session-capability";

/**
 * The work-panel tab showing one delegation as a conversation (issue #917).
 *
 * Every `Task` call of the delegation chain opens a turn: the prompt the
 * parent sent renders as a user row, and the rows the delegate produced under
 * that call render with the main transcript's own message-list language.
 *
 * The footer carries the shared composer editor: while the chain runs,
 * sending steers it; once settled, sending continues it. Images staged in
 * the panel ride the same prompt-attachment boundary as the main composer.
 * Liveness, Send and Stop all read the one derived execution view (live
 * `AgentStatus` authority over the persisted topology), so a leaf the
 * runtime is executing reads running even while its parent is idle, and a
 * stale persisted `running` marker never overrides a known-empty set.
 *
 * The tab is its whole chain, not one run of it: status and transcript resolve
 * the chain's newest run, so a continuation opened elsewhere (a new card,
 * another tab, a parent `Task(resume)`) never strands this one.
 */
export function SubagentTranscriptTab({ delegationId }: { delegationId: string }) {
  return (
    <TranscriptDisclosureProvider key={delegationId}>
      <SubagentTranscriptSurface delegationId={delegationId} />
    </TranscriptDisclosureProvider>
  );
}

function SubagentTranscriptSurface({ delegationId }: { delegationId: string }) {
  const { t, i18n } = useTranslation();
  const language = i18n.language || "en";
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  // The delegate detail is its own source: the chain's scoped page plus the
  // root `Task` records that identify it. It never reads the main conversation's
  // window, so the parent browsing around cannot empty this panel.
  const history = useSubagentHistory(activeSessionId ?? "", delegationId);
  const messages = history.messages;
  const isRunning = useAppStore(
    (state) => (activeSessionId ? state.runningSessions[activeSessionId] ?? false : false),
  );
  const session = useAppStore((state) =>
    state.sessions.find((item) => item.id === state.activeSessionId),
  );
  const source = session?.source;
  const isRemote = source === "remote" || (activeSessionId?.startsWith("remote:") ?? false);
  const isNative = source === "pi-native" || (activeSessionId?.startsWith("native-pi:") ?? false);
  const readOnlySession = isRemote || isNative;
  const canSteerParent = useChatSessionCapability("canSteer");
  const canPromptParent = useChatSessionCapability("canPrompt");
  const enterToSend = useAppStore((state) => state.settings?.enterToSend ?? true);
  // The live execution authority for this session: the raw array identity
  // is stable in the store, so the set is memoized from it. Present (even
  // empty) is authoritative; absent is unknown.
  const executingIds = useAppStore((state) =>
    activeSessionId ? state.agentStatuses[activeSessionId]?.executingDelegationIds : undefined,
  );
  const executingAuthority = useMemo(
    () =>
      executingAuthorityFromStatus(
        executingIds === undefined
          ? undefined
          : {
              sessionId: activeSessionId ?? "",
              isRunning: false,
              pendingToolConfirmations: 0,
              executingDelegationIds: executingIds,
            },
      ),
    [executingIds],
  );

  const toolItems = useMemo(
    () =>
      messages
        .filter((message) => message.role === "tool")
        .map((message) => ({ kind: "tool" as const, message })),
    [messages],
  );
  const delegationTimings = useMemo(
    () => collectDelegationTimings(toolItems),
    [toolItems],
  );
  const statuses = useMemo(
    () => collectDelegationStatuses(toolItems, { turnLive: isRunning }),
    [toolItems, isRunning],
  );
  // Chain-latest active delegation (F5): after d1 -> d2 the old tab follows
  // the same chain, so status and transcript target the latest id.
  const activeDelegationId = useMemo(
    () => subagentChainLatestDelegationId(messages, delegationId),
    [messages, delegationId],
  );
  const snapshotOutcome = useMemo<SubagentOutcome>(() => {
    const chain = messages.filter(
      (message) => message.role === "tool" && toolResultPayload(message) &&
        typeof toolResultPayload(message) === "object" &&
        (toolResultPayload(message) as { delegationId?: unknown }).delegationId === activeDelegationId,
    );
    const last = chain.at(-1);
    if (last) return subagentOutcome(last, statuses);
    const direct = statuses.get(activeDelegationId);
    return direct ?? "aborted";
  }, [messages, activeDelegationId, statuses]);
  // The unified derived view, by the one precedence rule: an explicit
  // recorded terminal status for the chain-latest dispatch id outranks
  // a transiently naming authority; otherwise known executing
  // membership decides over the inferred snapshot. Ancestors are
  // resolved by their own ids in the dock; this tab's header, editor,
  // Send and Stop read the chain-latest delegation's resolution.
  const explicitTerminals = useMemo(
    () => collectExplicitTerminalOutcomes(toolItems),
    [toolItems],
  );
  const outcome = resolveDelegationOutcome(
    snapshotOutcome,
    activeDelegationId,
    executingAuthority,
    explicitTerminals.get(activeDelegationId),
  );
  const running = outcome === "running";
  // Nested cards read each delegation's outcome resolved against the same
  // executing authority the header and dock use, through the same
  // provenance-aware collection the timeline cards use, under the one
  // precedence rule: an explicit recorded terminal status keeps its
  // outcome; otherwise a known set forces `running` for named dispatch
  // ids and demotes a stale `running` snapshot (including a payload-only
  // running Task with no lifecycle entry) for ids it does not name.
  // Unknown authority keeps the snapshot map.
  const nestedDelegationStatuses = useMemo(
    () =>
      executingAuthority === undefined
        ? statuses
        : collectDelegationStatuses(toolItems, { turnLive: isRunning, executingDelegationIds: executingAuthority }),
    [statuses, toolItems, isRunning, executingAuthority],
  );
  const transcriptStatuses = useMemo(() => {
    if (executingAuthority === undefined) return statuses;
    const resolved = new Map(statuses);
    resolved.set(activeDelegationId, outcome);
    return resolved;
  }, [statuses, activeDelegationId, outcome, executingAuthority]);
  // Minimal ancestry path (Main / … / this chain) from the Task records this
  // tab already carries: each payload's `parentDelegationId` names the
  // immediate spawner. Shown only when a parent link actually resolves —
  // a root delegation renders no path rather than an invented one.
  const ancestryPath = useMemo(() => {
    const byDelegation = new Map<string, { label: string; parent?: string }>();
    for (const message of messages) {
      if (message.role !== "tool") continue;
      const payload = toolResultPayload(message);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      const record = payload as Record<string, unknown>;
      const id = typeof record.delegationId === "string" ? record.delegationId : "";
      if (!id || byDelegation.has(id)) continue;
      const args = (message.toolArgs ?? {}) as Record<string, unknown>;
      const label =
        (typeof args.description === "string" && args.description) ||
        (typeof record.agent === "string" && record.agent) ||
        id;
      byDelegation.set(id, {
        label,
        ...(typeof record.parentDelegationId === "string" && record.parentDelegationId
          ? { parent: record.parentDelegationId }
          : {}),
      });
    }
    const labels: string[] = [];
    let cursor: string | undefined = activeDelegationId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const node = byDelegation.get(cursor);
      if (!node) return null;
      labels.unshift(node.label);
      cursor = node.parent ? subagentChainLatestDelegationId(messages, node.parent) : undefined;
      if (node.parent && cursor === node.parent) cursor = node.parent;
    }
    return labels.length > 1 ? labels.map((label) => label) : null;
  }, [messages, activeDelegationId]);

  const delegateSettings = useMemo(() => {
    const result = messages.find((message) => {
      if (message.role !== "tool") return false;
      const payload = toolResultPayload(message);
      return payload && typeof payload === "object" && !Array.isArray(payload) &&
        "delegationId" in payload && payload.delegationId === activeDelegationId;
    });
    return {
      modelId: result ? delegateModelId(result) : "",
      thinkingLevel: result ? delegateThinkingLevel(result) : undefined,
    };
  }, [messages, activeDelegationId]);
  const instantiated = useMemo(
    () => subagentChainInstantiated(messages, activeDelegationId),
    [messages, activeDelegationId],
  );
  const continuable = shouldShowSubagentContinue({
    outcome,
    hasInstance: instantiated,
    canPromptParent,
    readOnlySession,
  });
  // Submission workflow (draft, staged images, identity-guarded send)
  // lives in the dedicated controller hook; the tab keeps rendering.
  const {
    text,
    images,
    imagePreview,
    editDraft,
    sending,
    sendError,
    attachmentsAllowed,
    steerBlockedReason,
    steerEnabled,
    continueEnabled,
    sendComposer,
  } = useSubagentComposerController({
    delegationId,
    activeDelegationId,
    activeSessionId,
    running,
    continuable,
    readOnlySession,
    canSteerParent,
    canPromptParent,
  });

  // Turns are built from the one child projection the tab draws: retained
  // page rows plus in-flight activity the page has not confirmed. A child in
  // either source brings its prompt, and no source can leave an orphan prompt.
  // The header's reconstructed statuses ride along, so a persisted `running`
  // row reclassified after a restart draws no prompt either.
  const transcriptResult = useMemo(
    () => buildSubagentTranscript(history.transcriptMessages, activeDelegationId, { statuses: transcriptStatuses }),
    [history.transcriptMessages, activeDelegationId, transcriptStatuses],
  );
  // The turns are the data; the flat unit list is what the pane mounts, so a
  // hydration batch is a row offset inside it rather than a second projection.
  // Units of rows that did not change are reused, which lets the memoized row
  // components bail out of a batch commit.
  const unitCacheRef = useRef<readonly SubagentTranscriptUnit[] | null>(null);
  const transcriptUnits = useMemo(() => {
    const built = buildSubagentTranscriptUnits(transcriptResult?.turns);
    const stable = stabilizeSubagentTranscriptUnits(unitCacheRef.current, built);
    unitCacheRef.current = stable;
    return stable;
  }, [transcriptResult]);
  // The window's keys are the units that actually render, decided by the
  // same predicate the row layer gates on: a unit that renders nothing
  // (dismissed empty error, compact finished thinking) can hold no slice
  // slot and no spacer height. Hidden units still ride along inside the
  // mounted range below, so a runtime handoff anchored on their
  // `messageId` keeps its independent row.
  const dismissedAssistantErrors = useAppStore(
    (state) => state.dismissedAssistantErrorMessages,
  );
  const thinkingCompact = useAppStore(
    (state) => resolveThinkingDisplayMode(state.settings?.thinkingDisplayMode) === "compact",
  );
  const displayUnits = useMemo(
    () => transcriptUnits.filter(
      (unit) => isSubagentUnitVisible(unit, dismissedAssistantErrors, { compact: thinkingCompact, running }),
    ),
    [transcriptUnits, dismissedAssistantErrors, thinkingCompact, running],
  );
  const transcriptKeys = useMemo(
    () => displayUnits.map((unit) => unit.key),
    [displayUnits],
  );
  const promptKeys = useMemo(
    () =>
      new Set(
        displayUnits.filter((unit) => unit.kind === "prompt").map((unit) => unit.key),
      ),
    [displayUnits],
  );
  /** The fixed older-loading band above the slice; its height sits outside window coordinates. */
  const reserveRef = useRef<HTMLDivElement | null>(null);
  // A handoff checkpoint is numbered by its place among this tab's accepted
  // checkpoints: the runtime persists no generation number, and the row must
  // not invent one. The order of the rows the reader is looking at is the only
  // stable index available.
  const handoffOrdinals = useMemo(() => {
    const ordinals = new Map<string, number>();
    for (const turn of transcriptResult?.turns ?? []) {
      for (const row of turn.rows) {
        if (row.kind !== "tool" || !handoffCheckpoint(row.message)) continue;
        ordinals.set(row.message.id, ordinals.size + 1);
      }
    }
    return ordinals;
  }, [transcriptResult]);
  // Runtime self-handoff checkpoints ride the root `Task` records (entry
  // context) and live Task rows. Each is anchored at its real
  // `throughRowId` and only renders when that row is loaded; numbering is
  // unified with the legacy checkpoints by physical transcript position.
  const runtimeHandoffs = useMemo(() => {
    const entry = history.entry;
    const allowed = new Set<string>([
      delegationId,
      activeDelegationId,
      ...(entry ? [entry.tabKey, entry.canonicalId, ...entry.aliases] : []),
    ]);
    const taskRows = [
      ...(entry?.context ?? []),
      ...messages,
      ...history.liveActivity,
    ];
    const loadedIds = new Set(history.transcriptMessages.map((m) => m.id));
    const views = runtimeHandoffCheckpoints(taskRows, allowed)
      .filter((view) => loadedIds.has(view.checkpoint.throughRowId));
    const byAnchor = new Map<string, RuntimeHandoffCheckpointView[]>();
    for (const view of views) {
      const list = byAnchor.get(view.checkpoint.throughRowId) ?? [];
      list.push(view);
      byAnchor.set(view.checkpoint.throughRowId, list);
    }
    return { byAnchor, views };
  }, [history.entry, history.liveActivity, history.transcriptMessages, messages, delegationId, activeDelegationId]);
  const unifiedHandoffOrdinals = useMemo(() => {
    if (runtimeHandoffs.views.length === 0) return handoffOrdinals;
    const ordinals = new Map<string, number>();
    const position = new Map(history.transcriptMessages.map((m, i) => [m.id, i] as const));
    const events: { at: number; key: string }[] = [];
    for (const [messageId] of handoffOrdinals) {
      const at = position.get(messageId);
      if (at !== undefined) events.push({ at, key: messageId });
    }
    for (const ordinalKey of handoffOrdinals.keys()) {
      if (!position.has(ordinalKey)) {
        // Legacy rows outside the loaded window keep their relative order
        // after all loaded rows, matching the previous numbering input.
        events.push({ at: Number.MAX_SAFE_INTEGER, key: ordinalKey });
      }
    }
    for (const view of runtimeHandoffs.views) {
      events.push({ at: position.get(view.checkpoint.throughRowId) ?? 0, key: view.key });
    }
    events.sort((a, b) => a.at - b.at);
    events.forEach((event, index) => {
      if (!ordinals.has(event.key)) ordinals.set(event.key, index + 1);
    });
    // Any legacy ordinal the loop above somehow missed keeps a number.
    for (const [key, value] of handoffOrdinals) {
      if (!ordinals.has(key)) ordinals.set(key, value);
    }
    return ordinals;
  }, [handoffOrdinals, runtimeHandoffs, history.transcriptMessages]);

  // A child that is genuinely working shows the transcript's own working
  // indicator at the end of its rows. It is suppressed while the child waits on
  // the user — a permission card or a question elsewhere in the app owns that
  // state, and claiming the child is working would hide the wait.
  const pendingPermissions = useAppStore((state) => state.pendingPermissions);
  const pendingAsks = useAppStore((state) => state.pendingAsks);
  const childToolCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const turn of transcriptResult?.turns ?? []) {
      for (const row of turn.rows) {
        if (row.kind === "tool" && row.message.toolCallId) {
          ids.add(row.message.toolCallId);
        }
      }
    }
    return ids;
  }, [transcriptResult]);
  const waitingOnUser = useMemo(() => {
    if (!activeSessionId || childToolCallIds.size === 0) return false;
    for (const permission of pendingPermissions[activeSessionId] ?? []) {
      if (childToolCallIds.has(permission.toolCallId)) return true;
    }
    for (const ask of pendingAsks[activeSessionId] ?? []) {
      if (childToolCallIds.has(ask.toolCallId)) return true;
    }
    return false;
  }, [activeSessionId, childToolCallIds, pendingAsks, pendingPermissions]);
  const showWorking = running && !waitingOnUser;
  // Delegate handoff attempts for this chain only: frames whose envelope
  // parent is a Task call in this tab's chain. Main-session frames and
  // other delegates' frames never appear here.
  const sessionHandoffActivities = useAppStore((state) =>
    activeSessionId ? state.handoffActivities[activeSessionId] : undefined,
  );
  const delegateActivities = useMemo(() => {
    // Exact attribution: only the Task calls that spawned THIS tab's chain
    // (the selected delegation or its chain-latest continuation) count as
    // parents. Every other tool call — nested grandchildren this child
    // spawned, sibling delegations — is a different delegation's parent
    // and its handoff frames must never surface in this tab.
    const parents = new Set<string>();
    const chainIds = new Set([delegationId, activeDelegationId]);
    const sources = [
      ...(history.entry?.context ?? []),
      ...messages,
      ...history.liveActivity,
    ];
    for (const message of sources) {
      if (message.role !== "tool" || !message.toolCallId) continue;
      const payload = toolResultPayload(message);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      const ownerId = (payload as { delegationId?: unknown }).delegationId;
      if (typeof ownerId === "string" && chainIds.has(ownerId)) {
        parents.add(message.toolCallId);
      }
    }
    return delegateHandoffActivities(sessionHandoffActivities, parents);
  }, [sessionHandoffActivities, messages, history.liveActivity, history.entry, delegationId, activeDelegationId]);
  // The working baseline is the chain's newest child reply: a new reply id
  // resets it, streaming tokens keep it, and the same transcript restores it
  // after unmount. Only before the first reply does the delegation's own
  // timing stand in.
  const workingStartedAt = useMemo(
    () =>
      subagentLatestReplyStartedAt(messages, activeDelegationId) ??
      delegationTimings.get(activeDelegationId)?.startedAt,
    [messages, activeDelegationId, delegationTimings],
  );
  // The header totals read the canonical index: `messages` is a fresh array
  // per streamed frame, and an inert revision of the registered source
  // reuses the previous analysis instead of refolding the chain per token.
  const chainMetrics = useMemo(
    () => subagentTranscriptIndex(messages).metrics(activeDelegationId),
    [messages, activeDelegationId],
  );
  // One session average from the chain's canonical per-run client estimates:
  // the locally estimated content the client received over summed
  // first-to-last content spans. Legacy request- and stream-basis totals are
  // absent; failed, aborted, and in-flight turns never contributed; `—` when
  // the chain reported no usable figure.
  const throughputRate = throughputPerSecond(chainMetrics?.throughput);

  // The forward boundary and follow's own re-pin both ask whether the range
  // this pane ends at is the chain's newest row. The reader's window can sit
  // anywhere in the chain, so its bottom is the tail only while no later page
  // remains; both questions read the same fact through this ref, updated on
  // every render, instead of a second copy of the entry's state.
  const hasMoreAfterRef = useRef(history.hasMoreAfter);
  hasMoreAfterRef.current = history.hasMoreAfter;
  const loadedEndIsLatest = useCallback(() => !hasMoreAfterRef.current, []);
  const {
    scrollRef,
    contentRef,
    showJump,
    handleScroll: followScroll,
    jumpToLatest,
    scheduleFollowScroll,
    releaseFollow,
    holdReadingPosition,
    settleReadingPosition,
    isPinned,
    readerIntentAt,
    disclosureAnchorNotifier,
  } = useFollowScroll({
    repinRequiresGesture: true,
    loadedEndIsLatest,
    windowedHold: true,
    // This pane mounts inside the commit that opens the work panel, and its
    // first paint is the loading state: pinning in the layout phase would
    // force a synchronous relayout of the whole page (the main transcript
    // beside the panel included) before that paint and before the history
    // read's passive effect can run. See `pinAfterPaint` in the follow hook.
    pinAfterPaint: true,
  });
  /*
    Boundary paging, the main transcript's direction and its own gates:
    approaching the visible top continues the interval one page earlier and
    holds the fragment in view while the rows above it mount, approaching the
    visible bottom continues one page later. Neither stage is a control, and a
    page already in flight is never requested again by a scroll event. A pane's
    first frames are not a reading position, and a box without layout is at no
    position at all — the same reading the main transcript pages by. A forward
    page that cannot move the window stops asking; the explicit latest control
    is the way back to the tail from there.
  */
  const olderInFlight = useRef(false);
  const olderWheelScheduled = useRef(false);
  /** readerIntentAt stamp already spent by a wheel reach; scrolls cannot re-arm on it. */
  const olderWheelIntentSpent = useRef(-1);
  /**
   * The loaded messages when the older read was requested. The read is done
   * when a later commit names a different array and no read is in flight:
   * a page that grew the list settles the hold then, and a page that moved
   * nothing settles it the same way, with no timer of its own.
   */
  const olderMessagesBefore = useRef<typeof history.messages | null>(null);
  const [olderLoading, setOlderLoading] = useState(false);
  const latestInFlight = useRef(false);
  /** This pane has presented a row, so its geometry is a reading position. */
  const presented = useRef(false);
  const atOlderBoundary = useRef(false);
  /** A boundary grow is travelling to the loaded edge; its latch is kept. */
  const olderGrowPending = useRef(false);
  const newerGrowPending = useRef(false);
  const atNewerBoundary = useRef(false);
  /**
   * The newer read's spent-gesture lifecycle, bound to this tab identity
   * (`activeSessionId` + `delegationId`). It is not a second pending flag:
   * the host's `refreshing` and the window's `pending` stay the pending
   * truths, and this only records which gesture stamps the current read
   * has spent. The gate releases when the read's own promise ends and the
   * mount settles - a failed, joined, discarded, or unpublished read ends
   * the same way a landed one does. Switching identity drops the old
   * lifecycle unstamped, so the new source's gestures are never spent by
   * a read it did not begin.
   */
  const newerBoundaryRef = useRef(initialNewerBoundaryState());
  const newerGenerationRef = useRef(0);
  const newerIdentity = `${activeSessionId ?? ""}\0${delegationId}`;
  const newerIdentityRef = useRef(newerIdentity);
  if (newerIdentityRef.current !== newerIdentity) {
    newerIdentityRef.current = newerIdentity;
    newerBoundaryRef.current = resetNewerBoundaryIdentity(newerBoundaryRef.current, newerIdentity);
    atNewerBoundary.current = false;
  }
  /**
   * The loaded rows are the store's contiguous interval; the DOM mounts only
   * the window slice around the reader. A boundary reach grows that slice to
   * the loaded rows' edge first - one bounded step per frame, each holding
   * the reader's fragment - and only the completed travel is a page boundary
   * that reads the host. `windowPending` is that travel in progress (or a
   * search jump still owed), never "some loaded row is unmounted": unmounted
   * loaded rows are the steady state, represented by the spacers.
   */
  const paneVisible = useSubagentPaneVisible(scrollRef);
  const searchFocusIndex = useMemo(() => {
    const focus = history.focus;
    if (!focus) return null;
    const index = displayUnits.findIndex((unit) => unit.messageId === focus.messageId);
    return index >= 0 ? index : null;
  }, [history.focus, displayUnits]);
  const {
    windowState,
    registerRow,
    growTowardTop,
    growTowardBottom,
  } = useSubagentRowWindow({
    keys: transcriptKeys,
    promptKeys,
    scrollRef,
    topReserveRef: reserveRef,
    visible: paneVisible,
    isPinnedToTail: () => isPinned() && loadedEndIsLatest(),
    focusIndex: searchFocusIndex,
    focusRequestId: history.focus?.requestId ?? 0,
    focusPending: Boolean(history.focus) && searchFocusIndex === null,
  });
  const windowPending = windowState.pending;
  const windowPendingRef = useRef(windowPending);
  const atLoadedStartRef = useRef(windowState.atLoadedStart);
  const atLoadedEndRef = useRef(windowState.atLoadedEnd);
  /**
   * Length of the loaded list the published slice was computed for. The
   * older-page hold settles only once the slice names the grown list: in
   * the commit that carries the page the slice still describes the previous
   * list (the window reconciles the new keys after this pane's layout
   * effects), so settling then would measure a fragment that is not mounted
   * yet and either lose the correction or spend it on the new head.
   */
  const windowLoadedLengthRef = useRef(windowState.loadedLength);
  windowLoadedLengthRef.current = windowState.loadedLength;
  /** Latest published values for the newer lifecycle's settle attempts. */
  const refreshingRef = useRef(history.refreshing);
  const displayUnitsLengthRef = useRef(displayUnits.length);
  useLayoutEffect(() => {
    windowPendingRef.current = windowPending;
    atLoadedStartRef.current = windowState.atLoadedStart;
    atLoadedEndRef.current = windowState.atLoadedEnd;
    refreshingRef.current = history.refreshing;
    displayUnitsLengthRef.current = displayUnits.length;
  });
  // The windowState of the latest commit, for gesture callbacks that fire
  // after the travel they armed has already settled in a newer commit.
  const windowStateRef = useRef(windowState);
  windowStateRef.current = windowState;
  // The mounted range in the full unit list: window indices name display
  // units, and hidden units between the slice's first and last display
  // unit ride along so their anchored handoffs still emit (the row layer
  // gates their own measured rows). Hidden units outside the range stay
  // spacer-only — exactly like any other unmounted row.
  const visibleUnits = useMemo(() => {
    const slice = displayUnits.slice(windowState.start, windowState.end);
    if (!slice.length) {
      // No display row in the slice: an independent runtime handoff whose
      // anchor unit is hidden must not vanish with the display list. Hand
      // the row layer only the anchored hidden units; it gates their own
      // rows and emits just the checkpoint nodes.
      if (displayUnits.length > 0) return slice;
      return transcriptUnits.filter((unit) => runtimeHandoffs.byAnchor.has(unit.messageId));
    }
    let first = transcriptUnits.indexOf(slice[0] as SubagentTranscriptUnit);
    let last = transcriptUnits.indexOf(slice[slice.length - 1] as SubagentTranscriptUnit);
    if (first < 0 || last < first) return slice;
    // A slice reaching a display end reaches the original end too, so a
    // hidden unit carrying a handoff at the head/tail still rides along
    // (gated to no measured row of its own; only the checkpoint emits).
    if (windowState.start === 0) first = 0;
    if (windowState.end === displayUnits.length) last = transcriptUnits.length - 1;
    // Mid-list edges: extend over the contiguous hidden run just outside
    // the slice far enough to carry any anchored checkpoint there, never
    // past the neighbouring display unit the window left unmounted.
    const displaySet = new Set(displayUnits);
    for (let i = first - 1; i >= 0 && !displaySet.has(transcriptUnits[i] as SubagentTranscriptUnit); i--) {
      if (runtimeHandoffs.byAnchor.has((transcriptUnits[i] as SubagentTranscriptUnit).messageId)) first = i;
    }
    for (let i = last + 1; i < transcriptUnits.length && !displaySet.has(transcriptUnits[i] as SubagentTranscriptUnit); i++) {
      if (runtimeHandoffs.byAnchor.has((transcriptUnits[i] as SubagentTranscriptUnit).messageId)) last = i;
    }
    return transcriptUnits.slice(first, last + 1);
  }, [displayUnits, runtimeHandoffs.byAnchor, transcriptUnits, windowState.start, windowState.end]);
  const promptUnit =
    windowState.promptIndex === null ? null : (displayUnits[windowState.promptIndex] ?? null);
  // The pinned live-activity strip below the rows: what the chain is doing
  // now, projected beside the history window. The strip reuses the
  // transcript's own units (same conversion, same stable keys) and drops
  // only the unit keys the mounted slice — or its separate prompt — already
  // draws, so following the tail, where the same row merges inline, never
  // shows it twice, and a slice cut between a reply's thinking and answer
  // units keeps the undrawn half here instead of vanishing until the
  // reader pages to it.
  const liveActivityUnits = useMemo<readonly SubagentRowUnit[]>(
    () => liveActivityStripUnits(transcriptUnits, history.liveActivity, visibleUnits, promptUnit),
    [history.liveActivity, promptUnit, transcriptUnits, visibleUnits],
  );
  // In-flight activity is part of `transcriptMessages`, so it mounts with its
  // own turn and opening instead of a second section below the transcript.
  useLayoutEffect(() => {
    if (history.messages.length) presented.current = true;
  }, [history.messages]);
  /**
   * Ask the host for the older page this pane has already reached for.
   *
   * The label, the reading hold, and the row count the page commits against are
   * all captured in the same task as the reach, so only the page's own answer
   * can settle it.
   */
  const beginOlderRead = () => {
    // The reach that spends this read is spent with it. The boundary effect
    // below re-runs on commits touching its deps (the travel settling, the
    // read landing), so a latch left armed across the landing would answer
    // the prepended head as a fresh reach and page on with no gesture.
    atOlderBoundary.current = false;
    olderGrowPending.current = false;
    olderWheelIntentSpent.current = readerIntentAt();
    olderInFlight.current = true;
    setOlderLoading(true);
    olderMessagesBefore.current = history.messages;
    holdReadingPosition();
    history.loadOlder();
  };
  /**
   * The reach reads through this holder so the effect that flushes it never
   * captures a stale row count from an earlier commit.
   */
  const beginOlderReadRef = useRef(beginOlderRead);
  beginOlderReadRef.current = beginOlderRead;
  const requestOlder = () => {
    if (olderInFlight.current) return;
    if (!history.hasMoreBefore || history.refreshing || history.status === "loading") return;
    // Grow the mounted slice to the loaded head first. The top of a partly
    // travelled slice is not a page boundary, so asking the host for more
    // from there would read ahead of rows the reader cannot see yet. The
    // completed travel reads its page from the effect below, in the same
    // frame the slice reaches the loaded rows' first row.
    if (!atLoadedStartRef.current) {
      olderGrowPending.current = true;
      holdReadingPosition();
      growTowardTop();
      return;
    }
    beginOlderRead();
  };
  const settleNewerBoundary = () => {
    newerBoundaryRef.current = settleNewerBoundaryRead(newerBoundaryRef.current, newerIdentityRef.current, {
      refreshing: refreshingRef.current,
      windowPending: windowPendingRef.current,
      sliceNamesLoaded: windowLoadedLengthRef.current >= displayUnitsLengthRef.current,
    }, readerIntentAt());
  };
  const settleNewerBoundaryRef = useRef(settleNewerBoundary);
  settleNewerBoundaryRef.current = settleNewerBoundary;
  /**
   * Ask the host for the newer page this pane has already reached for.
   *
   * The reach is spent with the read, in both roads into it (the direct
   * reach below and the completed downward travel's effect): the boundary
   * effect re-runs on commits touching its deps (the travel settling, the
   * read landing), so a latch left armed across the landing would answer
   * the appended end as a fresh reach and page on with no gesture.
   */
  const beginNewerRead = () => {
    atNewerBoundary.current = false;
    newerGrowPending.current = false;
    const identity = newerIdentityRef.current;
    const generation = ++newerGenerationRef.current;
    newerBoundaryRef.current = beginNewerBoundaryRead(
      newerBoundaryRef.current, identity, generation, readerIntentAt());
    // The read's own end releases the gate - success, failure, a joined
    // read, a discarded answer, and a page that publishes nothing all
    // settle here. Gestures stamped while the answer was held are spent
    // at this stamp; the settle attempt below spends mount-time ones.
    const endNewerRead = () => {
      newerBoundaryRef.current = endNewerBoundaryRead(
        newerBoundaryRef.current, identity, generation, readerIntentAt());
      settleNewerBoundaryRef.current();
    };
    try {
      void history.loadNewer().then(endNewerRead, endNewerRead);
    } catch {
      endNewerRead();
    }
  };
  const beginNewerReadRef = useRef(beginNewerRead);
  beginNewerReadRef.current = beginNewerRead;
  const requestNewer = () => {
    if (newerBoundaryRef.current.read) return;
    if (history.refreshing || history.status === "loading") return;
    if (!history.hasMoreAfter || history.laterStalled) return;
    // Mirror of the older reach: grow the mounted slice to the loaded end
    // first. The bottom of a partly travelled slice is not a page boundary,
    // so asking the host for more from there would read ahead of rows the
    // reader cannot see yet. The completed travel reads its page from the
    // effect below, in the same frame the slice reaches the loaded rows' end.
    if (!atLoadedEndRef.current) {
      newerGrowPending.current = true;
      holdReadingPosition();
      growTowardBottom();
      return;
    }
    if (windowPendingRef.current) return;
    beginNewerRead();
  };
  // A completed upward travel to the loaded head is the older-page boundary.
  useLayoutEffect(() => {
    if (!windowState.atLoadedStart || windowPending) return;
    if (!atOlderBoundary.current) return;
    if (olderInFlight.current) return;
    if (!history.hasMoreBefore || history.refreshing || history.status === "loading") return;
    beginOlderReadRef.current();
  }, [
    windowState.atLoadedStart,
    windowPending,
    history.hasMoreBefore,
    history.refreshing,
    history.status,
  ]);
  // A completed downward travel to the loaded end is the newer-page boundary.
  useLayoutEffect(() => {
    if (!windowState.atLoadedEnd || windowPending) return;
    if (!atNewerBoundary.current) return;
    if (newerBoundaryRef.current.read) return;
    if (history.refreshing || history.status === "loading") return;
    if (!history.hasMoreAfter || history.laterStalled) return;
    beginNewerReadRef.current();
  }, [
    windowState.atLoadedEnd,
    windowPending,
    history.hasMoreAfter,
    history.laterStalled,
    history.refreshing,
    history.status,
  ]);
  // Release a finished newer read once the existing truths say so: the
  // host no longer reports a read in flight, the published slice names
  // the loaded rows, and the mount travel is done. The promise end above
  // attempts the same settle for endings that publish no commit at all
  // (an early exit that never toggles `refreshing`).
  useLayoutEffect(() => {
    settleNewerBoundaryRef.current();
  }, [history.refreshing, windowPending, windowState.loadedLength, displayUnits.length]);
  // The read's own completion settles its hold, once: a commit names a new
  // loaded array and no read is in flight any more. A page that grew the list
  // settles the same way as one that moved nothing, so neither a timer nor a
  // per-batch re-capture owns the ending. Settling only marks the read:
  // the follow hook then owns the position — coarse-writing while the held
  // fragment is unmounted and applying on its mounted frames — and later
  // layout frames re-drive it through its own observer.
  useLayoutEffect(() => {
    if (!olderInFlight.current || history.refreshing) return;
    if (history.messages === olderMessagesBefore.current) return;
    // The slice is recomputed for the grown list by the window's own layout
    // effect, which runs after this one: until the published slice names the
    // grown length, the held fragment is not mounted in the new list yet, so
    // settling now would spend the hold on a layout that cannot measure it.
    // Returning without clearing `olderInFlight` keeps the label and the
    // latch until the commit that publishes the grown slice re-runs this.
    if (windowState.loadedLength < displayUnits.length) return;
    if (windowLoadedLengthRef.current < displayUnits.length) return;
    olderInFlight.current = false;
    // The gesture that armed this read is spent by it: the settle's own
    // writes move the offset through the top band while the gesture is
    // still recent, and a scroll handler that re-arms on that stamp would
    // page again with no reader behind it.
    olderWheelIntentSpent.current = readerIntentAt();
    setOlderLoading(false);
    settleReadingPosition();
  }, [history.messages, history.refreshing, displayUnits.length, windowState.loadedLength, settleReadingPosition]);
  /**
   * The one explicit return to the tail: it reads the scope's newest page and
   * scrolls to the rows that read selected, so a pressed control never lands on
   * the bottom of a stale window.
   *
   * The read supersedes any page still in flight (a boundary reach that was
   * already armed), and the control stays armed until that read publishes: the
   * effect below jumps once the answer is in the entry and mounted, which is
   * what keeps button state and jump state the same transition.
   */
  const requestLatest = () => {
    if (latestInFlight.current) return;
    // A jump to the tail ends any top/bottom reach the reader made in the
    // window being left: keeping that latch armed would let the boundary
    // effect answer the tail window's first slice as if it were the older
    // page the reader asked for before the jump.
    atOlderBoundary.current = false;
    atNewerBoundary.current = false;
    if (!history.hasMoreAfter) {
      jumpToLatest();
      return;
    }
    latestInFlight.current = true;
    // The explicit tail read supersedes both the older page still in flight and
    // the batches that page queued: neither may land in the window the read
    // replaces, and the reader must not be scrolled to a stale bottom.
    olderInFlight.current = false;
    newerBoundaryRef.current = discardNewerBoundaryRead(
      newerBoundaryRef.current, newerIdentityRef.current, readerIntentAt());
    setOlderLoading(false);
    releaseFollow();
    history.loadLatest();
  };
  useLayoutEffect(() => {
    if (!latestInFlight.current || history.refreshing) return;
    if (!windowState.atLoadedEnd) return;
    latestInFlight.current = false;
    atOlderBoundary.current = false;
    atNewerBoundary.current = false;
    jumpToLatest();
  }, [history.messages, history.refreshing, jumpToLatest, windowState.atLoadedEnd]);
  const handleScroll: UIEventHandler<HTMLDivElement> = (event) => {
    followScroll(event);
    const el = scrollRef.current;
    // No reading position before this pane has presented a row, and none in a
    // pane whose box has no layout.
    if (!el || !presented.current || !transcriptHasLayout(el)) return;
    const atTop = isHistoryRevealPosition(el, isPinned());
    // Arm only outside a read in flight: the landing compensation scrolls
    // the offset while the page settles, and arming on those would let the
    // boundary effect spend the latch on the prepended head. Disarm on a
    // non-top offset only once no travel is pending - mounting rows above
    // the reader moves the offset transiently during the travel itself.
    if (
      atTop &&
      !atOlderBoundary.current &&
      !olderInFlight.current &&
      (olderGrowPending.current ||
        (readerIntentAt() > olderWheelIntentSpent.current &&
          isRecentScrollGesture(performance.now(), readerIntentAt())))
    ) {
      atOlderBoundary.current = true;
      requestOlder();
    } else if (!atTop && !windowPendingRef.current && !olderGrowPending.current) {
      atOlderBoundary.current = false;
    }
    // The newer boundary is only a boundary once the window is built: every
    // row the read loaded has to be laid out before a bottom reach means the
    // reader reached the window's end rather than a half-mounted run.
    // It is also only a boundary for a reader who drove it here. This pane
    // grows its own rows above a released reader, the browser compensates by
    // moving the offset down, and the last compensation lands on the window's
    // bottom - a clamp that looks exactly like a reach. Reading forward
    // therefore needs the reader's own gesture - a wheel, a touch scroll, a
    // scrollbar drag, or a native scrolling key, every one of which the follow
    // hook records.
    //
    // The window's bottom is not the chain's newest row while later pages
    // remain: a reader who reaches it continues the window and a local pin
    // cannot veto that read. The jump control follows its own rule and stays
    // available whenever later rows exist.
    const atBottom = isReaderForwardReach({
      now: performance.now(),
      lastReaderInputAt: readerIntentAt(),
      pinned: isPinned(),
      hydrationPending: windowPendingRef.current,
      atRangeBottom: isLaterRevealPosition(el),
      hasMoreAfter: hasMoreAfterRef.current,
    });
    if (
      atBottom &&
      !atNewerBoundary.current &&
      canArmNewerBoundary(newerBoundaryRef.current, readerIntentAt())
    ) {
      atNewerBoundary.current = true;
      requestNewer();
    } else if (!atBottom) {
      atNewerBoundary.current = false;
    }
  };
  const runWheelReach = () => {
      olderWheelScheduled.current = false;
      const current = scrollRef.current;
      if (!current || olderInFlight.current || !isHistoryRevealPosition(current, isPinned())) {
        atOlderBoundary.current = false;
        return;
      }
      // The travel this gesture armed may have completed in a commit newer
      // than the closure's: sync the loaded-edge refs from the latest
      // window state so the read is spent here instead of waiting on a
      // boundary effect whose deps no longer change.
      atLoadedStartRef.current = windowStateRef.current.atLoadedStart;
      atLoadedEndRef.current = windowStateRef.current.atLoadedEnd;
      windowPendingRef.current = windowStateRef.current.pending;
      if (readerIntentAt() <= olderWheelIntentSpent.current || olderInFlight.current) {
        atOlderBoundary.current = false;
        return;
      }
      olderWheelIntentSpent.current = readerIntentAt();
      requestOlder();
  };
  const handleWheel: WheelEventHandler<HTMLDivElement> = (event) => {
    const el = scrollRef.current;
    // The wheel's own direction only says whether this is a top reach; the
    // follow hook has already recorded the gesture itself, whichever way it
    // points, because a downward wheel is what makes the window's end a reach
    // instead of a clamp.
    // The reveal check belongs to the deferred frame below, not to this
    // one: a wheel is judged at the offset it is about to produce, and the
    // native scroll for this gesture has not landed yet when the wheel
    // fires. Checking the pre-gesture offset here would refuse exactly the
    // reaches that start a few pixels outside the reveal band.
    if (!el || event.deltaY >= 0 || !presented.current || !transcriptHasLayout(el)) return;
    // A tall Task brief can remain the visible anchor while older children
    // prepend after it. The scroller then stays at the top and emits no second
    // scroll event for another wheel reach, so the boundary latch must not
    // suppress the next explicit upward gesture. Defer the read until after
    // the wheel's native scroll so the hold captures the reader's final offset.
    if (olderInFlight.current || atOlderBoundary.current || olderWheelScheduled.current) return;
    atOlderBoundary.current = true;
    olderWheelScheduled.current = true;
    requestAnimationFrame(runWheelReach);
  };
  // Several delegation tabs can be open at once, so an explicit search hit
  // is claimed only by the tab whose own conversation contains the message;
  // the other tabs stay where the reader left them.
  const searchTarget = useMemo(() => {
    const focus = history.focus;
    if (!focus) return null;
    // A search hit is claimed once the row is really here: an entry opened for
    // the target reads the page that contains it, so the highlight never lands
    // on a row this tab does not own.
    const present = messages.some((message) => message.id === focus.messageId);
    return present ? { ...focus, sessionId: activeSessionId ?? "" } : null;
  }, [activeSessionId, history.focus, messages]);

  // A search hit is mounted before it is aligned: the focus effect can only
  // find a row that is in the DOM, so the pane's own batches bring the row it
  // names into the mounted run (bounded, one batch per frame, exactly like the
  // rest of the page), and the aligned install happens on the commit where that
  // row is actually mounted. A hit is never answered by mounting the page in one
  // commit.
  // The focus effect re-installs when the mounted rows change as well as when
  // the loaded ones do: a batch that mounts the target is the commit that can
  // align it.
  const transcriptContentVersion = useMemo(
    () => ({
      units: transcriptUnits,
      mounted: visibleUnits.length,
      start: windowState.start,
      end: windowState.end,
      promptIndex: windowState.promptIndex,
    }),
    [transcriptUnits, visibleUnits, windowState],
  );
  useTranscriptSearchFocus({
    target: searchTarget,
    source:
      messages.find((message) => message.id === searchTarget?.messageId)?.content ?? "",
    scrollRef,
    contentRef,
    contentVersion: transcriptContentVersion,
    // Only a fresh hit owns the viewport: the same hit re-installs on every
    // content commit and must not release follow (or drop a page's reading
    // position hold) each time the window grows.
    onNavigate: (fresh: boolean) => {
      if (fresh) releaseFollow();
    },
  });

  // Passive, like the follow hook's mount pin: this jump reads the scroller's
  // height, and in the layout phase that read forces a synchronous relayout
  // of the whole page before first paint. After paint the layout is clean;
  // a search target clearing mid-session still lands one frame later.
  useEffect(() => {
    if (!searchTarget) jumpToLatest();
  }, [jumpToLatest, searchTarget]);

  useLayoutEffect(() => {
    scheduleFollowScroll();
  }, [messages, scheduleFollowScroll]);

  const contextKnown =
    typeof chainMetrics?.contextTokens === "number" &&
    Number.isFinite(chainMetrics.contextTokens);
  const contextValue = contextKnown
    ? formatCompactTokens(chainMetrics.contextTokens as number, language)
    : "—";
  // The metrics group's slots are fixed: a figure no segment of the chain
  // reported keeps its labelled dash, so the header never grows a slot as a
  // run starts reporting and never explains the dash with a helper.
  const spendTokens = chainMetrics?.usage?.totalTokens;
  const spendValue =
    typeof spendTokens === "number" && Number.isFinite(spendTokens)
      ? formatCompactTokens(spendTokens, language)
      : "—";
  // Only counters the chain actually reported are stated: a Task result that
  // carried context/spend alone states no activity figure at all instead of
  // inventing `0 turns · 0 calls`, while a reported zero is stated as zero.
  const activityLabel = [
    typeof chainMetrics?.turns === "number"
      ? `${formatCount(chainMetrics.turns, language)} ${t("chat.subagentMetricsTurnsUnit", { count: chainMetrics.turns })}`
      : null,
    typeof chainMetrics?.toolCalls === "number"
      ? `${formatCount(chainMetrics.toolCalls, language)} ${t("chat.subagentMetricsCallsUnit", { count: chainMetrics.toolCalls })}`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ") || null;
  const modelLabel = [delegateSettings.modelId, delegateSettings.thinkingLevel]
    .filter(Boolean)
    .join(" · ");
  const readonlyReason = !running && !continuable
    ? !instantiated
      ? t("panel.subagentNoInstance")
      : readOnlySession
        ? t("chat.subagentSteerReadOnly")
        : t("panel.subagentReadOnly")
    : null;
  const composerPlaceholder = running
    ? (steerBlockedReason ?? t("chat.subagentSteerPlaceholder"))
    : t("chat.subagentContinuePlaceholder");
  const sendLabel = sending
    ? running
      ? t("chat.subagentSteerSending")
      : t("chat.subagentContinueSending")
    : running
      ? t("chat.subagentSteerSend")
      : t("chat.subagentContinueSend");
  const hasContent = text.value.trim().length > 0 || images.references.length > 0;
  const sendDisabled = running
    ? !steerEnabled || !hasContent
    : !continueEnabled || !hasContent;
  const primaryAction = composerPrimaryAction(running, hasContent, !running || steerEnabled);
  const readOnlyComposer = !running && !continuable;
  const editorBlocked = readOnlyComposer ? true : running ? !steerEnabled : sending;
  useComposerAutosize(text.ref, text.value, "subagent-panel");
  const attachError = images.error
    ? images.error.code === "not-an-image"
      ? t("chat.subagentImagesOnly")
      : images.error.code === "unavailable"
        ? t("chat.subagentAttachUnavailable")
        : (images.error.detail ?? null)
    : null;

  return (
    <SubagentTitleProvider messages={messages}>
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
      <div className="subagent-transcript-tab" data-testid="subagent-transcript-tab">
        <div className="subagent-transcript-header" data-testid="subagent-panel-header">
          <span className="subagent-transcript-status" role="status">
            {t(`chat.subagentStatus.${outcome}`)}
          </span>
          {ancestryPath ? (
            <span className="subagent-transcript-ancestry" data-testid="subagent-ancestry">
              {t("chat.subagentAncestryLabel")}: {[t("chat.subagentAncestryRoot"), ...ancestryPath].join(" / ")}
            </span>
          ) : null}
          {chainMetrics ? (
            <div
              className="subagent-transcript-metrics"
              role="group"
              aria-label={t("chat.subagentMetricsLabel")}
              title={activityLabel ?? undefined}
            >
              <span className="subagent-transcript-metric">
                <span className="subagent-transcript-metric-label">
                  {t("chat.subagentMetricsContextLabel")}
                </span>
                <span className="subagent-transcript-metric-value" data-testid="subagent-metrics-context">
                  {contextValue}
                </span>
              </span>
              <span className="subagent-transcript-metric">
                <span className="subagent-transcript-metric-label">
                  {t("chat.subagentMetricsSpendLabel")}
                </span>
                <span className="subagent-transcript-metric-value" data-testid="subagent-metrics-spend">
                  {spendValue}
                </span>
              </span>
              {activityLabel ? (
                <span className="subagent-transcript-metric">
                  <span className="subagent-transcript-metric-value" data-testid="subagent-metrics-activity">
                    {activityLabel}
                  </span>
                </span>
              ) : null}
              <span
                className="subagent-transcript-metric"
                data-testid="subagent-metrics-throughput"
              >
                <span className="subagent-transcript-metric-label">
                  {t("chat.subagentThroughputLabel")}
                </span>
                <span className="subagent-transcript-metric-value">
                  {throughputRate === null
                    ? "—"
                    : t("chat.subagentThroughputValue", {
                        count: formatThroughputRate(throughputRate, language),
                      })}
                </span>
              </span>
            </div>
          ) : null}
        </div>
        {/* The scroll area and its jump control share one containing block:
          the control anchors to this transcript viewport, so it sits just
          above the footer at any footer height instead of guessing it. */}
        <div className="subagent-transcript-viewport">
          <div
            data-scroll-owner="follow"
            ref={scrollRef}
            className="subagent-transcript-scroll"
            onScroll={handleScroll}
            onWheel={handleWheel}
            role="log"
            aria-live="polite"
            aria-label={t("panel.subagent")}
            tabIndex={0}
          >
            {/* The loaded rows are retained whole; the mounted count is the
              window slice (plus a turn's separate prompt), and the state is
              pending only while that slice is still travelling or a search
              jump is owed - so a reader (and the rendered tests) can tell
              "still mounting" from "at the head". */}
            <div
              ref={contentRef}
              className="subagent-transcript-list"
              data-hydration-state={windowPending ? "pending" : "ready"}
              data-hydration-loaded={transcriptUnits.length}
              data-hydration-mounted={displayUnits.slice(windowState.start, windowState.end).length + (promptUnit ? 1 : 0)}
              data-window-start={windowState.start}
              data-window-end={windowState.end}
            >
              {/* Boundary paging has no control of its own: reaching the top
                reads the previous page and holds the fragment in view, exactly
                like the main transcript. The line only states the read. */}
              <div
                ref={reserveRef}
                className="subagent-transcript-earlier transcript-history-loading"
                role="status"
                aria-live="polite"
                aria-hidden={!olderLoading}
                data-testid="subagent-history-older-loading"
              >
                <span className="subagent-transcript-earlier-label transcript-history-loading-label">
                  {t("chat.loadingEarlierMessages")}
                </span>
              </div>
              {history.status === "loading" && !transcriptResult ? (
                <div className="subagent-transcript-loading" role="status" data-testid="subagent-history-loading">
                  {t("chat.loadingSession")}
                </div>
              ) : null}
              {history.error ? (
                <div className="subagent-transcript-error" role="alert" data-testid="subagent-history-error">
                  <span>{t("chat.subagentHistoryFailed")}</span>
                  <TooltipButton
                    type="button"
                    className="link-btn"
                    tooltip={t("chat.subagentHistoryRetry")}
                    ariaLabel={t("chat.subagentHistoryRetry")}
                    onClick={history.retry}
                  >
                    {t("chat.subagentHistoryRetry")}
                  </TooltipButton>
                </div>
              ) : null}
              {transcriptResult ? (
                <>
                  {promptUnit ? (
                    <>
                      <div
                        className="subagent-transcript-spacer"
                        aria-hidden="true"
                        style={{ height: windowState.promptTopSpacer }}
                      />
                      <SubagentTranscriptRows
                        units={[promptUnit]}
                        handoffOrdinals={unifiedHandoffOrdinals}
                        runtimeHandoffs={runtimeHandoffs.byAnchor}
                        running={running}
                        delegationStatuses={nestedDelegationStatuses}
                        delegationTimings={delegationTimings}
                        registerRow={registerRow}
                      />
                      <div
                        className="subagent-transcript-spacer"
                        aria-hidden="true"
                        style={{ height: windowState.promptGapSpacer }}
                      />
                    </>
                  ) : (
                    <div
                      className="subagent-transcript-spacer"
                      aria-hidden="true"
                      style={{ height: windowState.topSpacer }}
                    />
                  )}
                  <SubagentTranscriptRows
                    units={visibleUnits}
                    handoffOrdinals={unifiedHandoffOrdinals}
                        runtimeHandoffs={runtimeHandoffs.byAnchor}
                    running={running}
                    delegationStatuses={nestedDelegationStatuses}
                    delegationTimings={delegationTimings}
                    registerRow={registerRow}
                  />
                  <div
                    className="subagent-transcript-spacer"
                    aria-hidden="true"
                    style={{ height: windowState.bottomSpacer }}
                  />
                </>
              ) : history.status === "empty" ? (
                <div className="subagent-transcript-empty" role="status" data-testid="subagent-history-empty">
                  {t("panel.subagentHistoryEmpty")}
                </div>
              ) : history.status === "loading" || history.status === "error" ? null : (
                <div className="subagent-transcript-empty" role="status">
                  {t("panel.subagentEmpty")}
                </div>
              )}

              {showWorking ? <WorkingIndicator startedAt={workingStartedAt} /> : null}
              <HandoffActivityList activities={delegateActivities} />
            </div>
          </div>
          {/*
            The transcript's own jump control. A bounded range whose newer rows
            are not loaded keeps it for the same reason the main transcript
            does: its bottom is not the live tail. Pressing it reads the tail
            and scrolls to the rows that read selected, never to the bottom of
            the range the reader has left.
          */}
          {showJump || history.hasMoreAfter ? (
            <TooltipButton
              type="button"
              className="jump-latest-btn subagent-transcript-jump"
              tooltip={t("chat.scrollToBottom")}
              ariaLabel={t("chat.scrollToBottom")}
              onClick={requestLatest}
            >
              <IconArrowDown size={14} />
            </TooltipButton>
          ) : null}
        </div>
        {liveActivityUnits.length ? (
          <section
            className="subagent-transcript-live-activity"
            aria-label={t("panel.subagentLiveActivity")}
            data-testid="subagent-live-activity"
          >
            <div className="subagent-transcript-live-activity-title">
              {t("panel.subagentLiveActivity")}
            </div>
            <div className="subagent-transcript-live-activity-rows">
              <SubagentTranscriptRows
                units={liveActivityUnits}
                handoffOrdinals={unifiedHandoffOrdinals}
                        runtimeHandoffs={runtimeHandoffs.byAnchor}
                running={running}
                delegationStatuses={nestedDelegationStatuses}
                delegationTimings={delegationTimings}
              />
            </div>
          </section>
        ) : null}
        <footer className="subagent-transcript-composer" data-testid="subagent-panel-footer">
          <ComposerShell className="subagent-transcript-shell" gated={editorBlocked}>
            <ComposerImageStrip
              references={images.references}
              sources={imagePreview.sources}
              onOpen={(reference) => imagePreview.open(reference)}
              onRemove={(id) => images.remove(id)}
              onPreview={t("chat.imagePreview.title")}
              onRemoveLabel={(name) => t("chat.removeFileReference", { name })}
              failedLabel={t("chat.imagePreview.error")}
            />
            <ComposerInput
              imagePreview={imagePreview}
              inputRef={text.ref}
              value={text.value}
              placeholderText={
                readOnlyComposer
                  ? (readonlyReason ?? t("panel.subagentReadOnly"))
                  : composerPlaceholder
              }
              placeholderKey={`subagent-${outcome}`}
              inputBlocked={editorBlocked}
              pasting={images.busy}
              enterToSend={enterToSend}
              runActive={running}
              title={readOnlyComposer ? (readonlyReason ?? undefined) : undefined}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData?.files ?? []);
                if (!files.length) return;
                event.preventDefault();
                void images.paste(files);
              }}
              onSubmit={() => void sendComposer()}
              onInsertNewline={() => text.insertNewline()}
              onInput={editDraft}
              onCompositionStart={() => undefined}
              onCompositionEnd={() => text.syncFromEditor()}
              onSettledInput={() => undefined}
              onFocus={() => undefined}
              onBlur={() => undefined}
            />
            {readOnlyComposer ? null : (
              <div className="subagent-transcript-composer-controls composer-toolbar">
                <div className="composer-left">
                  <TooltipButton
                    type="button"
                    className="icon-btn icon-btn-square"
                    tooltip={t("chat.addImages")}
                    ariaLabel={t("chat.addImages")}
                    disabled={images.busy || !attachmentsAllowed || readOnlySession}
                    onClick={() => void images.pick()}
                  >
                    <IconImage size={15} aria-hidden="true" />
                  </TooltipButton>
                </div>
                <div className="composer-right">
                  <span
                    className="subagent-transcript-model-static"
                    aria-label={`${t("chat.model")}: ${delegateSettings.modelId || "—"}. ${t("chat.reasoningLevel")}: ${delegateSettings.thinkingLevel || "—"}`}
                    title={modelLabel || undefined}
                  >
                    <span className="composer-model-thinking-icon" aria-hidden="true"><IconBot size={14} /></span>
                    <span className="composer-model-thinking-model">{delegateSettings.modelId || "—"}</span>
                    <span className="composer-model-thinking-dot" aria-hidden="true">·</span>
                    <span className="composer-model-thinking-level">{delegateSettings.thinkingLevel || "—"}</span>
                  </span>
                  {primaryAction === "stop" ? (
                    <SubagentStopButton delegationId={activeDelegationId} running compact />
                  ) : (
                    <ComposerSendButton
                      tooltip={sendLabel}
                      ariaLabel={sendLabel}
                      disabled={sendDisabled}
                      onClick={() => void sendComposer()}
                    />
                  )}
                </div>
              </div>
            )}
          </ComposerShell>
          {attachError ? (
            <div className="subagent-transcript-error" role="alert">
              {attachError}
            </div>
          ) : null}
          {readOnlyComposer || !sendError ? null : (
            <div className="subagent-transcript-error" role="alert">
              {sendError}
            </div>
          )}
        </footer>
      </div>
    </DisclosureAnchorContext.Provider>
    </SubagentTitleProvider>
  );
}
