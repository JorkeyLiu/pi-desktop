import {
  readAppSource,
  readStoreSource,
  readTranscriptModule,
  readTranscriptSource,
  readComposerSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [
  app,
  appShell,
  secondaryWindows,
  pageLoaders,
  chatSurface,
  pane,
  transcript,
  toolRow,
  transcriptShared,
  minimap,
  composer,
  styles,
  store,
] =
  await Promise.all([
    readAppSource(),
    read("../src/features/app/AppShell.tsx"),
    read("../src/features/app/SecondaryWindows.tsx"),
    read("../src/lib/secondary-window-pages.ts"),
    read("../src/components/ChatSurface.tsx"),
    read("../src/components/SessionPane.tsx"),
    readTranscriptSource(),
    readTranscriptModule("ToolRow.tsx"),
    readTranscriptModule("shared.tsx"),
    read("../src/components/ConversationMinimap.tsx"),
    readComposerSource(),
    loadStyles(),
    readStoreSource(),
  ]);

test("streaming state stays inside the chat render boundary", () => {
  assert.match(appShell, /<ChatSurface \/>/);
  assert.doesNotMatch(appShell, /ChatSurface visible=/);
  assert.doesNotMatch(app, /useAppStore\(\(s\) => s\.messages\)/);
  assert.doesNotMatch(app, /<ChatTranscript/);
  assert.match(chatSurface, /export const ChatSurface = memo/);
  assert.match(chatSurface, /const messages = useAppStore/);
  assert.match(chatSurface, /visible=\{visible && id === visibleSessionId\}/);
  assert.match(chatSurface, /const StableComposer = memo\(Composer\)/);
});

test("chat configuration errors still navigate to agent settings", () => {
  assert.match(chatSurface, /store\.setSettingsTab\("agent"\)/);
  assert.match(chatSurface, /store\.setPage\("settings"\)/);
});

test("secondary destinations stay outside the initial shell bundle", () => {
  // The window layer owns the page modules through one loader table, and both
  // its `lazy()` wrappers and the idle warmup read that table: the chat shell
  // never carries a destination in its initial bundle, and no destination has a
  // second import path.
  for (const page of ["SettingsPage", "PluginsPage", "ScheduledPage"]) {
    assert.match(pageLoaders, new RegExp(`import\\("\\.\\./pages/${page}"\\)`));
  }
  for (const kind of ["settings", "plugins", "scheduled"]) {
    assert.match(
      secondaryWindows,
      new RegExp(`secondaryWindowPageLoaders\\.${kind}\\(\\)`),
    );
  }
  assert.doesNotMatch(secondaryWindows, /import\("\.\.\/\.\.\/pages\//);
  assert.doesNotMatch(appShell, /pages\/SettingsPage/);
  assert.match(secondaryWindows, /<Suspense fallback={\<RoutePending \/>}>/);
  assert.match(secondaryWindows, /const \[mountedKinds, setMountedKinds\] = useState/);
});

test("bootstrap cannot replay navigation after destination state changes", () => {
  assert.match(app, /const bootstrapStartedRef = useRef\(false\);/);
  assert.match(
    app,
    /useEffect\(\(\) => \{\s*if \(bootstrapStartedRef\.current\) return;\s*bootstrapStartedRef\.current = true;[\s\S]*?void bootstrap\(\)\.finally\(\(\) => \{\s*void api\.menuRendererReady\(\)\.catch\(\(\) => undefined\);\s*\}\);\s*\}, \[bootstrap\]\);/,
  );
  const subscriptions =
    app.match(/useEffect\(\(\) => \{\s*const offEvent = api\.onAgentEvent[\s\S]*?\n  \}, \[/)?.[0] ?? "";
  assert.ok(subscriptions);
  assert.doesNotMatch(subscriptions, /bootstrap\(\)/);
});

test("stream rendering avoids duplicate frame state and coalesces following", () => {
  assert.match(transcript, /const displayed = message\.content \|\| "";/);
  assert.doesNotMatch(transcript, /useTypewriter/);
  assert.doesNotMatch(transcript, /setVisibleLen/);
  assert.match(transcript, /const scheduleFollowScroll = useCallback/);
  assert.match(transcript, /followFrameRef\.current !== 0/);
  // The projection has one clock: the UI notification publish that delivers
  // messages/compactions. A second, deferred copy of the whole projection
  // kept the live body on the previous snapshot after that publish, so the
  // rendered entries read the current projection directly — first commit,
  // reading window, and pane reveal included, with no special case left.
  assert.match(transcript, /getTranscriptProjection\(messages, compactions\)/);
  assert.doesNotMatch(transcript, /useDeferredValue\(projection\)/);
  assert.doesNotMatch(transcript, /deferredProjection/);
  assert.match(
    transcript,
    /const \{ entries, visible, history: allHistoryEntries \} = projection;/,
  );
  assert.doesNotMatch(transcript, /buildTranscriptEntries\(renderedMessages/);
  assert.match(transcript, /const TranscriptHistory = memo/);
  assert.match(transcript, /const TranscriptTail = memo/);
  assert.match(transcript, /function transcriptEntryEqual/);
  // The incremental projection preserves the history array across tail updates;
  // runtime work-count tests cover its behavior, not only this wiring.
  assert.match(
    transcript,
    /history: allHistoryEntries \} = projection/,
  );
  assert.match(transcript, /<TranscriptHistory entries=\{historyEntries\}/);
  assert.match(transcript, /<TranscriptTail[\s\S]*?entry=\{tailEntry\}/);
  assert.match(transcript, /activityGroupPropsEqual/);
  assert.match(transcript, /assistantTurnPropsEqual/);
});

test("expanded live tool output stays local to the changed row", () => {
  // No row opens itself, so only a row the user opened walks its payload and a
  // Bash burst does not rerender every sibling.
  assert.match(transcript, /const ToolRow = memo\(function ToolRow/);
  assert.match(transcript, /function toolRowPropsEqual\(/);
  // A Task card is not a disclosure: it renders the child's card and never
  // walks a payload for a body it does not have, so the only rows that format
  // output are the ones the reader opened.
  assert.match(transcript, /if \(variant === "task"\) return <SubagentTaskCard \{\.\.\.props\} \/>;/);
  // A Task row additionally re-renders on its own delegation's status and
  // timing; every other row stops at the message identity check.
  assert.match(transcript, /if \(previous.variant !== "task"\) return true;/);
  assert.doesNotMatch(transcript, /autoOpenLatest/);
  assert.match(transcript, /if \(open && hasDetails && disclosure\.parentVisible/);
  assert.match(transcript, /const blocks = open && hasDetails \? presentation\.current\?\.blocks : null/);
});

test("stream event bursts are coalesced until a paint or terminal event", () => {
  assert.match(store, /createFrameBatcher<AgentEventEnvelope>/);
  assert.match(store, /streamUpdates.enqueue\(/);
  assert.match(store, /streamUpdates.flushNow\(\)/);
  assert.match(store, /event.type === "message_update"/);
  assert.match(store, /event.type === "tool_update"/);
});

test("tool errors stay local to their rows instead of failing the activity group", () => {
  assert.doesNotMatch(toolRow, /const hasFailure = items.some/);
  assert.doesNotMatch(toolRow, /processingFailedAfter/);
  assert.doesNotMatch(toolRow, /tool-activity-group[\s\S]*?failed/);
  // Failures remain visible in the row header; a failed row still does not open
  // its payload on its own. Only the checklist takes an opening default, and
  // status never feeds it.
  assert.match(
    toolRow,
    /const disclosure = useAutomaticDisclosure\(\s*action === "todo" && runOutcome\(message\) !== "failed",\s*revealRequest,\s*disclosureKey\("tool", message\.id\),\s*\);/
  );
  assert.doesNotMatch(toolRow, /useAutomaticDisclosure\(\s*(failed|status)\b/);
  assert.match(transcript, /bodyEvents: \{ onPointerDownCapture: claim, onFocusCapture: claim \}/);
  // A failed call keeps its own row wording: a run reads its outcome, and a
  // runtime error or failed browser/steer payload reads as Failed.
  assert.match(toolRow, /const run = action === "run" \? runOutcome\(message\) : null/);
  assert.match(toolRow, /run === "failed"\s*\?\s*t\("chat\.toolFailed"\)/);
  assert.match(
    toolRow,
    /status === "error" \|\| browserFailedCall \|\| steerFailedCall\s*\?\s*t\("chat\.toolFailed"\)/,
  );
});

test("manual upward scrolling cancels pending transcript follow work", () => {
  assert.match(transcript, /reduceTranscriptScroll/);
  assert.match(
    transcript,
    /if \(transition\.releasedFollow\) cancelFollowScroll\(\)/,
  );
  assert.match(transcript, /pinnedRef\.current = transition\.pinned/);
  // The follow flag is recorded as what it is; the control's visibility is
  // derived from it (`shouldOfferLatestNavigation`), not copied from it.
  assert.match(transcript, /setFollowReleased\(!transition\.pinned\)/);
});

test("send re-pins before paint instead of flashing the old transcript position", () => {
  const turnStartEffect = transcript.match(
    /\/\/ Send \/ retry \/ regenerate[\s\S]*?useLayoutEffect\(\(\) => \{([\s\S]*?)\n  \}, \[[\s\S]*?\]\);/,
  )?.[1] ?? "";
  assert.match(turnStartEffect, /const turnStarted = isRunning && !wasRunningRef\.current/);
  assert.match(turnStartEffect, /cancelFollowScroll\(\)/);
  assert.match(turnStartEffect, /pinnedRef\.current = true/);
  assert.match(turnStartEffect, /scrollToBottom\(\)/);
  assert.match(transcript, /const targetTop = Math\.max\(0, el\.scrollHeight - el\.clientHeight\)/);
});

test("layout clamps after send cannot release transcript follow as a gesture", () => {
  assert.match(transcript, /const lastScrollGestureAtRef = useRef\(-Infinity\)/);
  assert.match(transcript, /markScrollGesture = useCallback/);
  // Input classification lives in the shared scroll helper (#324); the rules
  // themselves are unit-tested against `isScrollGestureInput`, so the
  // transcript only has to route real DOM events through it.
  assert.match(transcript, /readScrollInputContext\(/);
  // Production hoists the cast into a local `type` (the `ScrollInputType`
  // narrowing at the event boundary) and routes that local through the
  // classifier after attribution; the classifier rules themselves are
  // unit-tested directly against `isScrollGestureInput` in
  // transcript-scroll/disclosure-anchor, so this pins the wiring, not a
  // re-statement of the rules.
  assert.match(transcript, /const type = event\.type as ScrollInputType;/);
  assert.match(transcript, /if \(!isScrollGestureInput\(type, input\)\) \{/);
  assert.match(transcript, /el\.addEventListener\("wheel", markScrollGesture/);
  assert.match(transcript, /className="thread-wrap"\s+ref=\{wrapRef\}/);
  assert.match(transcript, /const gesturing = isRecentScrollGesture\(/);
  assert.match(
    transcript,
    /isRecentScrollGesture\(\s*performance\.now\(\),\s*lastScrollGestureAtRef\.current,\s*\)/,
  );
  assert.match(transcript, /if \(transition\.releasedFollow\) cancelFollowScroll\(\)/);
  assert.match(transcript, /if \(gesturing && transition\.releasedFollow\) \{/);
});

test("session activation pins a first visit and honors a runtime reading bookmark", () => {
  assert.match(
    chatSurface,
    /const activeSessionId = useAppStore\(\(state\) => state\.activeSessionId\);/,
  );
  assert.match(chatSurface, /<SessionPane\s*key=\{id\}\s*sessionId=\{id\}/);
  assert.match(pane, /sessionId=\{sessionId\}/);
  assert.doesNotMatch(chatSurface, /SessionLoadingSkeleton/);

  // Cold first visits still settle before paint; an evicted reading bookmark
  // takes priority over initialization. Chromium covers the actual lifecycle.
  const activationEffect = transcript.match(
    /useLayoutEffect\(\(\) => \{([\s\S]*?)\n  \}, \[cancelFollowScroll, releaseDisclosureAnchor, savedReadingPosition, scrollToBottom\]\);/,
  )?.[1];
  assert.ok(activationEffect);
  assert.match(activationEffect, /cancelFollowScroll\(\)/);
  assert.match(activationEffect, /pinnedRef\.current = savedReadingPosition\?\.pinned \?\? true/);
  assert.match(activationEffect, /setFollowReleased\(!pinnedRef\.current\)/);
  assert.match(activationEffect, /if \(pinnedRef\.current\) scrollToBottom\(\)/);
  assert.doesNotMatch(activationEffect, /smooth/);
});

test("a revealed pane restores its own scroll position in the layout phase", () => {
  // Captured on the way out and reapplied as the pane is revealed: a hidden
  // scroller can be clamped while its content grows off screen, and a passive
  // effect would leave one visible frame at the wrong offset (ADR 0137).
  const revealEffect = transcript.match(
    /useLayoutEffect\(\(\) => \{\n    const el = scrollRef\.current;\n    const becameHidden = ([\s\S]*?)\n  \}, \[\n    cancelFollowScroll,\n    paneVisible,\n    releaseDisclosureAnchor,\n    releasePrependAnchor,\n    scrollToBottom,\n  \]\);/,
  )?.[1];
  assert.ok(revealEffect, "the reveal must restore position in a layout effect");
  assert.match(revealEffect, /if \(becameHidden\) \{\s*releaseDisclosureAnchor\(\);\s*cancelFollowScroll\(\);[\s\S]*?releasePrependAnchor\(\);/);
  assert.doesNotMatch(revealEffect, /prependAnchorRef\.current = null/);
  assert.match(revealEffect, /retainedScrollTopRef\.current = lastLaidOutScrollTopRef\.current/);
  assert.match(revealEffect, /if \(pinnedRef\.current\) \{\s*scrollToBottom\(\);/);
  assert.match(revealEffect, /el\.scrollTop = retained/);
  assert.match(revealEffect, /lastScrollTopRef\.current = retained/);
});

test("pane paging callbacks and the history comparator keep streaming identities", async () => {
  // Inline arrows would mint new callback identities on every pane render and
  // defeat the transcript memo boundaries while a session streams.
  assert.match(pane, /const loadOlder = useCallback\(/);
  assert.match(pane, /const loadNewer = useCallback\(/);
  assert.match(pane, /const returnToLatestStable = useCallback\(/);
  assert.match(pane, /onLoadOlder=\{loadOlder\}/);
  assert.match(pane, /onLoadNewer=\{loadNewer\}/);
  assert.match(pane, /onReturnToLatest=\{returnToLatestStable\}/);
  assert.doesNotMatch(pane, /onLoadOlder=\{\(\) =>/);
  assert.doesNotMatch(pane, /onLoadNewer=\{\(\) =>/);
  assert.doesNotMatch(pane, /onReturnToLatest=\{\(\) =>/);

  // The history comparator fast-paths rows the projection reused by identity
  // instead of paying for a deep comparison per mounted entry per frame.
  const assistantTurn = await read("../src/features/chat/transcript/AssistantTurn.tsx");
  assert.match(
    assistantTurn,
    /entry === nextEntry \|\| transcriptEntryEqual\(entry, nextEntry\)/,
  );
});

test("a pane bounds its own first commit instead of rebuilding it", () => {
  // Progressive hydration must decide during render. Setting the gate from a
  // layout effect (`useState(true)` + `setHydrated(false)`) meant a switch
  // mounted the whole history, threw it away, and rebuilt it - three commits,
  // and the long sessions this protects paid for the full DOM anyway.
  const hydration = transcript.slice(
    transcript.indexOf("// Progressive hydration"),
    transcript.indexOf("const lastEntry = entries[entries.length - 1];"),
  );
  assert.ok(hydration.length > 0, "hydration block must exist");
  // Scoped to this pane's own mount (ADR 0137): the instance belongs to one
  // session, so the gate is local mount state rather than a comparison against
  // whichever session was rendered last. It still must be derived during render.
  assert.match(
    hydration,
    /const hydrationBounded =\s*!readingWindow && firstCommit &&/,
    "the gate must be derived during render, not set from an effect",
  );
  // The first commit is bounded by the initial mount budget, and the expansion
  // target is the steady-state window rather than the whole history (D261).
  assert.match(
    hydration,
    /allHistoryEntries\.length > TRANSCRIPT_INITIAL_MOUNT/,
  );
  assert.match(
    hydration,
    /const transcriptWindow = reduceTranscriptWindow\(\{[\s\S]*?initialCommit: hydrationBounded,/,
  );
  assert.match(
    hydration,
    /transcriptWindow\.bounded\s*\?\s*allHistoryEntries\.range\(allHistoryEntries\.length - transcriptWindow\.mounted\)/,
  );
  // No layout effect may flip the gate; that is what caused the extra commits.
  // (A layout effect that only re-anchors scrolling after the expansion is fine;
  // what must not come back is a layout effect deciding what to mount.)
  const hydrationGate = hydration.slice(
    0,
    hydration.indexOf("const historyEntries ="),
  );
  assert.doesNotMatch(hydrationGate, /useLayoutEffect/);
  assert.doesNotMatch(transcript, /setHydrated\(/);
  // The spacer only makes the bounded bottom reachable.
  assert.match(
    transcript,
    /\{hydrationBounded \? \([\s\S]*?transcript-hydration-spacer/,
  );
});

test("first-commit hydration expands without moving the transcript", () => {
  // A spacer sized per unmounted entry cannot match the rows it stands in for.
  // Mounting the real history then corrected that guess on screen, which is the
  // transcript jumping up and down like a page flip when a pane opens.
  assert.doesNotMatch(
    transcript,
    /TRANSCRIPT_INITIAL_MOUNT\) \* \d+/,
    "the hydration spacer must not derive its height from a per-entry estimate",
  );
  assert.doesNotMatch(
    transcript,
    /transcript-hydration-spacer[\s\S]{0,200}?minHeight/,
    "spacer height belongs to CSS, not to an inline per-entry computation",
  );

  // Re-pinning must happen in the layout phase of the expansion commit, before
  // paint - a passive effect leaves one visible frame at the wrong offset.
  const rebottom = transcript.match(
    /useLayoutEffect\(\(\) => \{\n\s*if \(hydrationBounded \|\| !boundedFirstCommitRef\.current\) return;([\s\S]*?)\n  \}, \[/,
  )?.[1];
  assert.ok(rebottom, "the hydration expansion must re-anchor in a layout effect");
  assert.match(rebottom, /boundedFirstCommitRef\.current = false/);
  assert.match(rebottom, /scrollToBottom\(\)/);
  // A user who scrolled up during the bounded frame keeps their position.
  assert.match(rebottom, /if \(!pinnedRef\.current\) return/);

  // The pending-re-anchor flag must not be written during render: StrictMode
  // double-renders and abandoned concurrent renders would set it for a commit
  // that never happens, re-bottoming a transcript the user had scrolled up in.
  assert.doesNotMatch(
    transcript,
    /if \(hydrationBounded\) boundedFirstCommitRef\.current/,
    "the pending re-anchor must be recorded from an effect, not during render",
  );
  assert.match(
    transcript,
    /boundedFirstCommitRef\.current = true;\n\s*const frame = requestAnimationFrame/,
    "the flag is armed in the same effect that queues the expansion",
  );
  assert.match(
    transcript,
    /if \(allHistoryEntries\.length > 0\) firstCommitRef\.current = false/,
    "an empty first paint must not spend the first-commit gate",
  );
});

test("minimap separates resize checks from message-position measurement", () => {
  assert.match(minimap, /buildConversationMinimapMarkers\(messages\)/);
  assert.match(minimap, /const markerIdentity = useMemo/);
  assert.match(minimap, /new ResizeObserver\(scheduleContentSettle\)/);
  assert.doesNotMatch(minimap, /new ResizeObserver\(scheduleResize\)/);
  assert.match(minimap, /setTimeout\(runContentMeasure, CONTENT_SETTLE_MS\)/);
  assert.match(minimap, /setTimeout\(runContentMeasure, CONTENT_MAX_WAIT_MS\)/);
  assert.match(minimap, /contentMaxWaitTimer \?\?= setTimeout/);
  assert.match(minimap, /clearContentTimers\(\);\s*cancelAnimationFrame\(scrollRaf\)/);
  assert.match(minimap, /resizeRaf = requestAnimationFrame\(\(\) => \{/);
  assert.match(minimap, /recomputeOffsets\(\);[\s\S]*?updateOverflow\(\);/);
  assert.match(minimap, /addEventListener\("scroll", scheduleScroll/);
  assert.match(minimap, /behavior: reduceMotion \? "auto" : "smooth"/);
});

test("minimap hover magnification never measures geometry per dash", () => {
  // applyMagnify runs on every mousemove frame. Reading a dash's offsetTop in
  // the same loop that writes --magnify forces a synchronous layout per dash, so
  // hovering a long conversation's rail cost O(markers) layouts a frame. Centers
  // are measured once per layout instead, and the hover loop only writes.
  const applyMagnify = minimap.slice(
    minimap.indexOf("const applyMagnify"),
    minimap.indexOf("const handleMouseMove"),
  );
  const loopStart = applyMagnify.indexOf("for (const { id, center }");
  assert.ok(loopStart > 0, "applyMagnify must iterate the cached centers");
  const loopBody = applyMagnify.slice(loopStart, applyMagnify.indexOf("\n    }\n", loopStart));
  assert.doesNotMatch(
    loopBody,
    /\.(offsetTop|offsetHeight|clientHeight|clientWidth|getBoundingClientRect|scrollTop|scrollHeight)\b/,
    "the per-dash loop must not read layout geometry",
  );
  assert.match(loopBody, /style\.setProperty\("--magnify"/);

  // The measurement pass is read-only, so it cannot thrash either.
  const measure = minimap.slice(
    minimap.indexOf("const measureMagnifyCenters"),
    minimap.indexOf("/* Fresh offset query"),
  );
  assert.match(measure, /btn\.offsetTop \+ btn\.offsetHeight \/ 2/);
  assert.doesNotMatch(measure, /style\.setProperty/);

  // Centers move when the marker set changes and when the rail is resized (its
  // gap is marker-count dependent and its height follows the composer).
  assert.match(
    minimap,
    /\}, \[markerIdentity, measureMagnifyCenters, recomputeOffsets, updateOverflow\]\)/,
  );
  const resize = minimap.slice(
    minimap.indexOf("const scheduleResize"),
    minimap.indexOf("// Initial offset computation"),
  );
  assert.match(resize, /measureMagnifyCenters\(\)/);
});

test("minimap re-measures dash centers when the rail's own box changes", () => {
  // The rail's height is `calc(var(--composer-dock-height) + 16px)` and the
  // composer republishes that variable on documentElement as its draft grows.
  // That moves every dash without changing the marker set and without a window
  // resize, so observing only the thread content left magnification tracking
  // stale positions while the user typed a multi-line prompt.
  assert.match(minimap, /new ResizeObserver\(\(\) => \{[\s\S]*?measureMagnifyCenters\)/);
  const railObserver = minimap.slice(
    minimap.indexOf("const rail = railRef.current;\n    if (!rail || typeof ResizeObserver"),
    minimap.indexOf("const jumpTo = useCallback("),
  );
  assert.ok(railObserver.length > 0, "the rail must be observed for its own resizes");
  assert.match(railObserver, /observer\.observe\(rail\)/);
  assert.match(railObserver, /observer\.disconnect\(\)/);
  assert.match(railObserver, /cancelAnimationFrame\(frame\)/);
  // `overflows` gates whether the rail is mounted, so the observer must reattach.
  assert.match(railObserver, /\}, \[measureMagnifyCenters, overflows\]\)/);
  // The composer is the source of that variable.
  assert.match(
    composer,
    /setProperty\(\s*"--composer-dock-height"/,
  );
});

test("motion feedback is composited, bounded, and accessible", () => {
  assert.match(styles, /@keyframes route-surface-in/);
  assert.match(styles, /@keyframes work-panel-in/);
  assert.match(styles, /@keyframes work-panel-out/);
  assert.match(styles, /translateX\(8px\)/);
  assert.match(styles, /\.composer-shell:focus-within/);
  assert.doesNotMatch(styles, /backdrop-filter:\s*blur/);
  assert.match(styles, /\.chat-error-notice > span[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.route-surface,[\s\S]*?animation-duration:\s*0\.01ms !important/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.work-panel\.is-exiting[\s\S]*?animation-duration:\s*0\.01ms !important/,
  );
});
