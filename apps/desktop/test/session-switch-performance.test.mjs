import {
  readMainModule,
  readStoreModule,
  readTranscriptSource,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [sessionRuntime, sessionSlice, sessionCoordination, events, sidebar, chatSurface, pane, panes, transcript, api, main, styles] =
  await Promise.all([
    readStoreModule("runtime/session-runtime.ts"),
    readStoreModule("slices/session-slice.ts"),
    readStoreModule("runtime/session-coordination.ts"),
    readStoreModule("slices/events-slice.ts"),
    read("../src/components/Sidebar.tsx"),
    read("../src/components/ChatSurface.tsx"),
    read("../src/components/SessionPane.tsx"),
    read("../src/lib/session-panes.ts"),
    readTranscriptSource(),
    read("../src/lib/api.ts"),
    readMainModule("ipc/session-ipc.ts"),
    loadStyles(),
  ]);
const store = [sessionRuntime, sessionSlice, sessionCoordination, events].join("\n");
const readingRuntime = await readStoreModule("runtime/transcript-reading-runtime.ts");
const readingView = await read("../src/hooks/use-transcript-view.ts");

test("session reads use a bounded tail and load older pages on demand", () => {
  assert.match(store, /SESSION_TRANSCRIPT_PAGE_SIZE = 100/);
  assert.match(store, /SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 \* 1024/);
  // The shared renderer reader owns history paging; canonical caches remain
  // exclusively live/action inputs. Behavioral coverage lives in transcript-reading.
  assert.match(readingRuntime, /loadTranscriptPage: async/);
  assert.match(readingRuntime, /messageBefore:\s*direction === "before"\s*\? view\.messageStart/);
  assert.doesNotMatch(readingRuntime, /sessionTranscriptCache|liveSessionTranscripts/);
  // The read-options shape (before/around/limit/contentLimit) is owned by the
  // shared package; the renderer re-exports it instead of mirroring the fields,
  // so IPC, remote validation, and the host keep one definition.
  assert.doesNotMatch(api, /export type SessionHistoryReadOptions = \{/);
  assert.match(api, /export type \{ SessionHistoryReadOptions \}/);
  assert.match(api, /normalizeSessionHistoryReadOptions/);
  assert.match(main, /messageBefore\?: number/);
  assert.match(
    main,
    /host\.call<\{ session\?: RuntimeSession \| null \}>\("session\.get"/,
  );
  assert.match(transcript, /onLoadOlder\?: \(\) => Promise<void>/);
  // The near-top band is one named constant shared by the scroll check and the
  // D269 boundary observer, so the two triggers cannot drift apart.
  assert.match(transcript, /HISTORY_REVEAL_THRESHOLD_PX/);
  // Both triggers go through one continuation rule, which also refuses to page a
  // pane whose first position has not settled yet.
  assert.match(transcript, /shouldContinueEarlierHistory\(\{/);
  assert.match(transcript, /pinned: pinnedRef\.current && !gesturing,/);
  // Paging is wired per retained pane (ADR 0137), so each pane requests its own
  // older pages rather than the surface requesting them for whichever session
  // happens to be active.
  assert.match(pane, /hasMoreBefore=\{transcript\.hasMoreBefore\}/);
  // The pane memoizes its paging callbacks (stable identities for the
  // transcript's memo boundaries) and wires the memoized older-page callback
  // as onLoadOlder — the same per-pane loadTranscriptPage(sessionId, "before").
  assert.match(pane, /const loadOlder = useCallback\(\s*\(\) => loadTranscriptPage\(sessionId, "before"\),/);
  assert.match(pane, /onLoadOlder=\{loadOlder\}/);
});

test("session reads are coalesced, bounded, and never globally serialized", () => {
  assert.match(store, /const SESSION_TRANSCRIPT_CACHE_LIMIT = 20/);
  assert.match(store, /const sessionDetailLoads = new Map/);
  // Both reduced-child opt-ins clamp identically at the runtime boundary:
  // only an idle local-engine session at request time may carry either,
  // and each then passes its shared bounded-latest-main eligibility gate.
  assert.match(store, /const idleLocal = localEngine && stateAtRequest\.runningSessions\[id\] !== true;/);
  assert.match(store, /idleLocal && projectChildPayloadsForRead\(options \?\? \{\}\) === true \? true : undefined;/);
  assert.match(store, /idleLocal && projectChildFactsForRead\(options \?\? \{\}\) === true \? true : undefined;/);
  // Coalescing key is the session id plus the read's projection shape, so
  // a facts read, a projected-payloads read, and a full read for the same
  // session are three distinct in-flight entries and never join each
  // other's promise (facts win when both reduced opt-ins are clamped on,
  // projected next, full otherwise); an in-flight tail read for the same
  // key is returned as-is.
  assert.match(store, /const loadKey = `\$\{id\}\|\$\{projectChildFacts \? "facts" : projectChildPayloads \? "projected" : "full"\}`;/);
  assert.match(store, /const active = sessionDetailLoads\.get\(loadKey\);/);
  assert.match(store, /if \(active && options\?\.messageBefore === undefined\) return active;/);
  assert.match(sessionSlice, /const detailPromise = runtime\.loadSessionDetail\(id, \{/);
  assert.doesNotMatch(store, /sessionSelectionQueue/);
});

test("only the latest navigation may commit a loaded transcript", () => {
  const selection = sessionSlice.match(
    /selectSession: async[\s\S]*?\n    newSession: async/,
  )?.[0] ?? "";
  assert.match(selection, /set\(\{ selectingSessionId: id, page: "chat" \}\)/);
  assert.match(selection, /navigationIntentIsCurrent\(intent\)/);
  // The final commit carries the live-merged substitution: committedMessages/
  // committedWindow start as the detail's selectedMessages/historyWindow and
  // are replaced by the cache authority's merged rows when a live cache
  // exists, so the "final" commit is still the one non-revalidating commit of
  // the loaded transcript.
  assert.match(selection, /let committedMessages = selectedMessages;/);
  assert.match(selection, /commitSelection\(committedMessages, false, committedWindow, "final"\)/);
  assert.ok(
    selection.indexOf("const detailPromise = runtime.loadSessionDetail(id, {") <
      selection.indexOf("await runtime.queueWorkspaceAlignment"),
  );
  // A warm switch must be revealed before any await, otherwise a session that is
  // already fully painted still waits for workspace alignment to show up.
  assert.match(
    selection,
    /commitSelection\(retainedMessages, true, undefined, "retained"\)/,
  );
  assert.ok(
    selection.indexOf("const retainedMessages") <
      selection.indexOf("await runtime.queueWorkspaceAlignment"),
    "the retained pane must be revealed before workspace alignment is awaited",
  );
  // Reusing an empty New Task slot is also a first-frame reveal: there is no
  // transcript to load, so the previous conversation must not linger.
  assert.match(selection, /sessionIsReusableEmpty/);
  assert.match(selection, /commitSelection\(\[\], true, EMPTY_SESSION_WINDOW, "retained"\)/);
  assert.ok(
    selection.indexOf('commitSelection([], true, EMPTY_SESSION_WINDOW, "retained")') <
      selection.indexOf("await runtime.queueWorkspaceAlignment"),
    "an empty destination must be revealed before workspace alignment is awaited",
  );
});

test("sidebar owns feedback and prefetch while store owns workspace alignment", () => {
  assert.match(sidebar, /const selectedSessionId = selectingSessionId \?\? activeSessionId/);
  assert.match(sidebar, /onPointerEnter=\{\(\) => scheduleSessionPrefetch\(session\.id\)\}/);
  assert.match(sidebar, /onFocus=\{\(\) => void prefetchSession\(session\.id\)/);
  const projectSelection = sidebar.match(
    /const selectProjectSession[\s\S]*?\n  const selectTemporarySession/,
  )?.[0] ?? "";
  assert.match(projectSelection, /await selectSession\(session\.id\)/);
  assert.doesNotMatch(projectSelection, /await selectProject\(|activateProject\(/);
});

test("each retained session keeps its own mounted pane", () => {
  // One pane per retained session, keyed by session id, so a switch reveals an
  // already-painted pane instead of re-pointing one transcript (ADR 0137).
  assert.match(
    chatSurface,
    /retainedSessionIds\.map\(\(id\) => \(\s*<SessionPane\s*key=\{id\}\s*sessionId=\{id\}\s*visible=\{visible && id === visibleSessionId\}\s*\/>/,
  );
  // The visible pane id comes from the single shared focused-session
  // selector (retained head, then activeSessionId), not a local derivation.
  assert.match(chatSurface, /const visibleSessionId = useAppStore\(\(state\) =>\s*resolveFocusedSessionId\(state\),\s*\);/);
  assert.match(panes, /export function resolveFocusedSessionId\(/);
  assert.match(panes, /state\.retainedSessionIds\?\.\[0\] \?\? state\.activeSessionId/);
  // The retention bound lives in a pure module, so eviction is unit-testable
  // (see session-panes.test.mjs) and other store paths can release a pane
  // without reaching into the component tree.
  assert.match(panes, /export const RETAINED_SESSION_PANE_LIMIT = 3/);
  assert.match(panes, /\.slice\(0, RETAINED_SESSION_PANE_LIMIT\)/);
  assert.match(panes, /export function retainSessionPane\(/);
  assert.match(panes, /export function releaseSessionPane\(/);
  assert.match(sessionSlice, /\.\.\.retainSessionPane\(state, id, messages\)/);
  // A pane reads the live projection only while it owns the active session.
  assert.match(
    readingView,
    /state\.activeSessionId === sessionId\s*\? state\.messages\s*:\s*\(?state\.retainedTranscripts\[sessionId\]/,
  );
  assert.doesNotMatch(chatSurface, /SessionLoadingSkeleton/);
  assert.doesNotMatch(styles, /session-loading-skeleton/);
});

test("hidden panes keep their layout box and stay inert", () => {
  // `display: none` would drop the layout box and reset every scroller inside
  // the pane, which is exactly the retention this relies on.
  const hidden =
    styles.match(/\.session-pane\[data-visible="false"\]\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(hidden, /position:\s*absolute/);
  assert.match(hidden, /visibility:\s*hidden/);
  assert.match(hidden, /content-visibility:\s*hidden/);
  assert.match(hidden, /pointer-events:\s*none/);
  assert.doesNotMatch(hidden, /display:\s*none/);
  assert.match(pane, /aria-hidden=\{visible \? undefined : true\}/);
  assert.match(pane, /inert=\{visible \? undefined : true\}/);
  // A hidden pane must not chase its stream; it re-anchors when revealed.
  assert.match(transcript, /if \(!paneVisibleRef\.current\) return;/);
});

test("a hidden pane does no reading work off screen", () => {
  // An unrendered scroller reports `scrollTop === 0`, which reads as "at the
  // top": without these gates a background session would page its own history
  // and measure row positions against a subtree the engine is not laying out.
  assert.match(transcript, /if \(!paneVisible\) return;\n\s*let frame = 0;/);
  assert.match(
    transcript,
    /const loadOlder = useCallback\(\(\) => \{[\s\S]*?if \(!paneVisibleRef\.current\) return;/,
  );
  assert.match(transcript, /\{paneVisible && !veilCovering \? \(\s*<ConversationMinimap/);
});

test("reopening a running session never lets durable detail erase its live tail", () => {
  assert.match(store, /class LiveSessionTranscriptSet extends Set<string>/);
  assert.match(store, /const liveSessionTranscripts = new LiveSessionTranscriptSet/);
  assert.match(store, /cacheBackgroundTranscriptEvent\(envelope\)/);
  // `let`: selection refreshes it after the reload run-state restore, so a
  // session the sidecar never stopped reopens as running (see
  // session-reload-running-status.test.mjs).
  assert.match(store, /let runningAtSelection = stateAtStart\.runningSessions\[id\] === true/);
  assert.match(store, /mergeLiveSessionMessages\(detail\.session\.messages \?\? \[\], liveMessages\)/);
  // The detail reader itself must preserve a live cache: otherwise its promise
  // can erase the partial row before selectSession reaches its final commit.
  assert.match(store, /liveSessionTranscripts\.has\(id\) \|\| state\.runningSessions\[id\]/);
  // A warm pane reveal renders the current projection directly: there is no
  // deferred copy of it, so no frame from before the stream was captured can
  // be revealed, and no reveal special case is needed for skipping it.
  assert.doesNotMatch(transcript, /deferredProjection/);
  assert.match(
    transcript,
    /const \{ entries, visible, history: allHistoryEntries \} = projection;/,
  );
});

test("reopening an idle session keeps a completed live tail until the durable page has it (D324)", () => {
  const selectBlock =
    sessionSlice.match(/selectSession: async[\s\S]*?\n    newSession: async/)?.[0] ?? "";
  assert.match(
    selectBlock,
    /runningAtSelection \|\|\s*currentState\.runningSessions\[id\] === true \|\|\s*runtime\.liveSessionTranscripts\.has\(id\)/,
  );
  assert.match(selectBlock, /durableCoversLiveSessionMessages\(/);
  assert.doesNotMatch(
    selectBlock,
    /if \(currentState\.runningSessions\[id\] !== true\) \{\s*liveSessionTranscripts\.delete\(id\);/,
  );
  assert.match(store, /import \{\s*[\s\S]*durableCoversLiveSessionMessages,/);
  assert.match(
    store,
    /event\.type === "message_end" \|\|[\s\S]*?liveSessionTranscripts\.add\(envelope\.sessionId\)/,
  );
});

test("a cold switch keeps the visible pane legible instead of dimming it", () => {
  assert.match(chatSurface, /aria-busy=\{sessionSwitching\}/);
  assert.match(chatSurface, /session-switch-progress/);
  assert.match(
    chatSurface,
    /Boolean\(selectingSessionId\) && selectingSessionId !== visibleSessionId/,
  );
  // Only the composer goes inert, so a prompt cannot reach the session being
  // left. The transcript keeps full contrast: the dim was itself a visible flash.
  assert.match(
    styles,
    /\.chat-surface\.session-switching > \.composer-dock\s*\{\s*pointer-events: none;\s*\}/,
  );
  assert.doesNotMatch(styles, /session-switching[\s\S]{0,200}?opacity: 0\.82/);
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.session-switch-progress > span[\s\S]*?animation: none/,
  );
});

// Source-contract tests below assert wiring shape only; the behavioral
// counterparts (cached-before-alignment visible, alignment-failure settle,
// single timing line, superseded-intent silence) live in
// scoped-history-main-transcript.test.mjs as behavior tests driving
// selectSession with deferred detail/alignment gates.
test("contract: the cached first revalidation commit is not gated by workspace alignment", () => {
  const selection = sessionSlice.match(
    /selectSession: async[\s\S]*?\n    newSession: async/,
  )?.[0] ?? "";
  // The detail read populates the transcript cache itself; the first
  // revalidation commit must be reachable from that cache landing without
  // first awaiting the serialized alignment queue.
  assert.match(selection, /detailPromise\.then\(/);
  assert.match(selection, /commitCachedSelection\("cached"\)/);
  assert.match(selection, /commitCachedSelection\("cachedAgain"\)/);
  assert.ok(
    selection.indexOf('commitCachedSelection("cached")') <
      selection.indexOf("await runtime.queueWorkspaceAlignment"),
    "the cached commit hook is registered before alignment is awaited",
  );
  // Alignment still runs, and a stale intent still stops the selection.
  assert.match(selection, /await runtime\.queueWorkspaceAlignment/);
});

test("contract: session opening records one structured timing line", () => {
  assert.match(sessionSlice, /session-open timing/);
  assert.match(sessionSlice, /alignBranch/);
  assert.match(sessionSlice, /alignQueuedMs/);
  assert.match(sessionSlice, /detailMs/);
  assert.match(sessionSlice, /intentCurrentAtEmit/);
  assert.match(sessionSlice, /let settled = false/);
});
