import { readAppSource, readStoreSource, readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const tabSource = await readFile(
  new URL("../src/components/workpanel/SubagentTranscriptTab.tsx", import.meta.url),
  "utf8",
);
const composerControllerSource = await readFile(
  new URL("../src/features/chat/composer/hooks/useSubagentComposerController.ts", import.meta.url),
  "utf8",
);
const rowsSource = await readFile(
  new URL("../src/features/chat/transcript/SubagentTranscriptRows.tsx", import.meta.url),
  "utf8",
);
const workPanelSource = await readFile(
  new URL("../src/components/workpanel/WorkPanel.tsx", import.meta.url),
  "utf8",
);
const tabsSource = await readFile(
  new URL("../src/lib/work-panel-tabs.ts", import.meta.url),
  "utf8",
);
const appSource = await readAppSource();
const transcriptSource = await readTranscriptSource();
const storeSource = await readStoreSource();
const workPanelCss = await readFile(
  new URL("../src/styles/work-panel.css", import.meta.url),
  "utf8",
);
const englishCatalogSource = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);
const chineseCatalogSource = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);


test("a Task card opens a real subagent tab in the work panel", () => {
  assert.match(transcriptSource, /const openSubagentTab = useAppStore\(\(state\) => state\.openSubagentTab\)/);
  assert.match(transcriptSource, /const panelSelectionId = delegationId \|\| message\.toolCallId \|\| message\.id;/);
  assert.match(transcriptSource, /openSubagentTab\(panelSelectionId, title\)/);
  assert.match(
    transcriptSource,
    /activeWorkPanelTabId === `subagent:\$\{panelSelectionId\}`/,
  );
  // Nothing to read until the call reports its delegation or child rows
  // (a handle-less legacy run counts via its reduced rows) or its retained
  // child-run facts report runs behind it, so an empty card stays disabled
  // rather than opening a tab with no transcript behind it.
  assert.match(
    transcriptSource,
    /const canOpen =\s*localToolsAllowed &&\s*\(Boolean\(delegationId\) \|\|\s*\(delegate\?\.items\.length \?\? 0\) > 0 \|\|\s*delegate\?\.hasChildRows === true \|\|\s*message\.childRunFacts\?\.hasRunFacts === true\);/,
  );
  assert.match(transcriptSource, /disabled=\{!canOpen\}/);
  assert.match(storeSource, /openSubagentTab: \(delegationId, title\) => \{/);
  assert.match(
    storeSource,
    /openWorkPanelTab\(subagentWorkPanelTab\(id, title \|\| undefined\)\)/,
  );
  // The overlay state and its actions are gone: closing happens per tab.
  assert.doesNotMatch(storeSource, /subagentPanel/);
  assert.doesNotMatch(storeSource, /toggleSubagentPanel|closeSubagentPanel/);
  assert.match(tabsSource, /\| "plugin"\s*\|\s*"subagent";/);
  assert.match(
    tabsSource,
    /export function subagentWorkPanelTab\(\s*delegationId: string,\s*title\?: string,\s*\): WorkPanelTab \{/,
  );
  assert.match(tabsSource, /id: `subagent:\$\{delegationId\}`/);
  assert.match(tabsSource, /tab\.kind === "subagent"\)/);
  // Retained runtime state must survive the session-switch sanitizer.
  assert.match(tabsSource, /export function subagentTabDisplayLabels\(/);
  assert.match(tabsSource, /tab\.kind === "subagent"\)/);
  // Retained runtime state must survive the session-switch sanitizer.
  assert.match(tabsSource, /export function subagentTabDisplayLabels\(/);
});

test("the work panel renders the delegation tab like every other resource", () => {
  assert.match(workPanelSource, /subagent: IconBot/);
  assert.match(workPanelSource, /if \(tab\.kind === "subagent"\) return tab\.label \?\? t\("panel\.tabs\.subagent"\);/);
  assert.match(workPanelSource, /const subagentTabsInOrder = tabs\.filter\(\(tab\) => tab\.kind === "subagent"\)/);
  assert.match(workPanelSource, /subagentTabDisplayLabels\(/);
  assert.match(workPanelSource, /\{activeTab\?\.kind === "subagent" && \(/);
  assert.match(
    workPanelSource,
    /<SubagentTranscriptTab delegationId=\{activeTab\.resource \?\? ""\} \/>/,
  );
  // The tab strip is never replaced by a dock heading or a back control.
  assert.doesNotMatch(workPanelSource, /work-panel-subagent-heading|work-panel-subagent-back/);
  assert.doesNotMatch(workPanelSource, /subagentPanel\?: SubagentPanelSelection/);
  assert.doesNotMatch(workPanelSource, /!subagentPanel &&/);
  // The shell no longer overrides visibility for a dock-only surface.
  assert.match(appSource, /const workPanelVisible = workPanelOpen;/);
  assert.doesNotMatch(appSource, /subagentPanelOpen/);
});

test("the delegation tab renders a message list with a compact model footer", () => {
  assert.match(tabSource, /data-testid="subagent-transcript-tab"/);
  // Chain-latest owns the view (F5): after d1 -> d2 every tab of the chain
  // follows it, so transcript, status, send, stop and continue all resolve
  // through the latest id and no tab is stranded.
  assert.match(tabSource, /subagentChainLatestDelegationId\(messages, delegationId\)/);
  assert.doesNotMatch(tabSource, /isStaleSubagentTab/);
  // The tab builds one transcript from the visible projection (history window
  // plus live activity), passing the header's reconstructed statuses so a
  // restart-reclassified `running` row shares the header outcome. A prompt
  // follows its visible children or its in-flight call; there is no separate
  // prompt-visibility callback or second live rule.
  assert.match(tabSource, /buildSubagentTranscript\(history\.transcriptMessages, activeDelegationId, \{ statuses: transcriptStatuses \}\)/);
  assert.doesNotMatch(tabSource, /promptVisible:/);
  assert.doesNotMatch(tabSource, /subagentHistoryRunPromptVisible/);
  // The row language lives in the dedicated row module; the tab mounts it from
  // the projected units, so a hydration batch grows the mounted run without the
  // surface rebuilding every row.
  assert.match(tabSource, /<SubagentTranscriptRows/);
  assert.match(tabSource, /units=\{visibleUnits\}/);
  assert.match(rowsSource, /className="message-row user"/);
  assert.match(rowsSource, /className="message-user-text selectable"/);
  assert.match(rowsSource, /className="message-row assistant"/);
  assert.match(rowsSource, /data-message-id=\{unit\.messageId\}/);
  assert.match(rowsSource, /data-message-id=\{message\.id\}/);
  // The footer is the shared composer surface restored for user-direct
  // control: steer a running child, continue a settled one, with staged
  // images; the model/thinking binding stays a read-only static label. Its
  // primary action is the shared send/stop slot: the chain-latest child's
  // compact emergency stop while running, the send button otherwise.
  assert.match(tabSource, /<footer className="subagent-transcript-composer" data-testid="subagent-panel-footer">/);
  assert.match(tabSource, /<ComposerShell /);
  assert.match(tabSource, /<ComposerInput/);
  assert.match(tabSource, /<ComposerImageStrip/);
  assert.match(tabSource, /<ComposerSendButton/);
  assert.match(tabSource, /subagent-transcript-model-static/);
  assert.doesNotMatch(tabSource, /subagent-transcript-model-picker/);
  assert.match(tabSource, /delegateModelId\(result\)/);
  assert.match(tabSource, /delegateThinkingLevel\(result\)/);
  // User-direct input is identity-captured per request and the tab mounts
  // the shared stop button (exactly one chain-latest id) in the same slot;
  // it never calls the stop API itself.
  assert.match(tabSource, /useSubagentComposerController\(\{/);
  assert.match(composerControllerSource, /api\.steerSubagent\(/);
  assert.match(composerControllerSource, /api\.continueSubagent\(/);
  assert.doesNotMatch(tabSource, /api\.stopSubagents\(/);
  assert.match(
    tabSource,
    /<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  assert.match(composerControllerSource, /captureSteerIdentity\(/);
  assert.match(composerControllerSource, /captureContinueIdentity\(/);
  assert.match(tabSource, /shouldShowSubagentContinue/);
  assert.match(composerControllerSource, /shouldClearSteerDraft/);
  assert.match(composerControllerSource, /subagentSteerBlockedReason\(/);
  assert.match(tabSource, /subagentChainInstantiated/);
  assert.match(composerControllerSource, /useComposerTextDraft/);
  assert.match(composerControllerSource, /useComposerImageAttachments/);
  assert.match(tabSource, /panel\.subagentNoInstance/);
  assert.match(tabSource, /panel\.subagentReadOnly/);
  assert.doesNotMatch(tabSource, /panel\.subagentStale/);
  assert.doesNotMatch(tabSource, /sendPrompt\(/);
  // The composer box carries its own historical shell/attachment styling.
  assert.match(workPanelCss, /\.subagent-transcript-composer \{/);
  assert.match(workPanelCss, /\.subagent-transcript-model-static \{/);
});

test("the tab owns one scroll surface and pins to the latest output", () => {
  assert.match(workPanelCss, /\.subagent-transcript-tab \{[^}]*flex-direction: column/);
  assert.match(workPanelCss, /\.subagent-transcript-scroll \{[^}]*overflow-y: auto/);
  // The only scroll surface reserves its gutter whether or not the rows
  // overflow: an opened command detail never narrows the content beside it.
  assert.match(
    workPanelCss,
    /\.subagent-transcript-scroll \{[^}]*scrollbar-gutter: stable;/,
  );
  // This pane grows its own rows above a released reader, so a browser
  // layout clamp must not read as a reach: the delegate opts out of re-pinning
  // follow without a reader gesture, and it never treats the end of a loaded
  // range as the tail while later rows remain.
  assert.match(
    tabSource,
    /useFollowScroll\(\{\s*repinRequiresGesture: true,\s*loadedEndIsLatest,\s*windowedHold: true,[\s\S]*?pinAfterPaint: true,\s*\}\)/,
  );
  assert.match(tabSource, /const loadedEndIsLatest = useCallback\(\(\) => !hasMoreAfterRef\.current/);
  assert.doesNotMatch(tabSource, /fragmentMeasured|isRowMeasured/);
  // A reader reach at the loaded end continues the window when later rows
  // remain, which is the fact the boundary reads.
  assert.match(tabSource, /hasMoreAfter: hasMoreAfterRef\.current,/);
  assert.match(tabSource, /ref=\{scrollRef\}/);
  assert.match(tabSource, /onScroll=\{handleScroll\}/);
  // The jump control selects the newest window before it scrolls: scrolling a
  // stale window to its bottom would show the bottom of history, not the tail.
  assert.match(tabSource, /onClick=\{requestLatest\}/);
  assert.match(tabSource, /releaseFollow\(\);\n?[\s\S]*?history\.loadLatest\(\);/);
  assert.match(tabSource, /role="log"/);
  assert.match(tabSource, /aria-live="polite"/);
  assert.match(tabSource, /tabIndex=\{0\}/);
  assert.match(tabSource, /useTranscriptSearchFocus\(\{/);
});

test("an older page's reading hold settles only once the read completes and the slice names the grown list", () => {
  // The window recomputes the slice for the prepended keys in its own layout
  // effect, after this pane's settle effect: settling in the commit that
  // carries the page would measure a fragment the stale slice has not mounted
  // in the new list (run13: reach child-1-1601 drifted to the new head).
  // Completion is the loaded array the read itself published (a page that
  // moved nothing settles the same way), and the follow hook — not a
  // per-batch re-capture or a timer in this pane — owns convergence after it.
  assert.match(tabSource, /history\.messages === olderMessagesBefore\.current/);
  assert.match(tabSource, /windowState\.loadedLength < transcriptUnits\.length/);
  assert.match(tabSource, /windowLoadedLengthRef\.current < transcriptUnits\.length/);
  assert.match(tabSource, /transcriptUnits\.length, windowState\.loadedLength, settleReadingPosition/);
  // Settling spends the arming gesture with the read: the settle writes
  // move the offset through the top band inside the gesture window, and
  // re-arming on that stamp would page again without a reader (the
  // reopened anchor tail paged straight to the head).
  assert.match(tabSource, /olderInFlight\.current = false;[\s\S]*?olderWheelIntentSpent\.current = readerIntentAt\(\);[\s\S]*?settleReadingPosition\(\);/);
  assert.doesNotMatch(tabSource, /batchHoldRef|beforePublish|olderSettlingUntil/);
});

test("a newer page's spent gesture is bound to the read's own end, per tab identity", () => {
  // The behavior itself is covered against the pure lifecycle in
  // subagent-newer-boundary.test.mjs; here only the wiring is pinned: the
  // pane spends through that lifecycle (never a home-grown in-flight flag
  // released by a new array), releases on the read promise's own end, and
  // resets unstamped when the tab identity switches source.
  assert.match(tabSource, /from "..\/..\/lib\/subagent-newer-boundary";/);
  assert.match(tabSource, /history\.loadNewer\(\)\.then\(endNewerRead, endNewerRead\)/);
  assert.match(tabSource, /canArmNewerBoundary\(newerBoundaryRef\.current, readerIntentAt\(\)\)/);
  assert.match(tabSource, /resetNewerBoundaryIdentity\(newerBoundaryRef\.current, newerIdentity\)/);
  assert.doesNotMatch(tabSource, /newerInFlight|newerMessagesBefore|newerIntentSpent/);
});

test("the jump control anchors to the transcript viewport, not the footer", () => {
  // The control shares one containing block with the scrollport and nothing
  // else: its `bottom` is a fixed gap above that viewport, which is the
  // footer's own top edge, so no footer height has to be guessed. The panel
  // body it used to be positioned against also contains the footer, which is
  // why a guessed offset could land the control inside the box.
  assert.match(workPanelCss, /\.subagent-transcript-viewport \{[^}]*position: relative/);
  assert.match(workPanelCss, /\.subagent-transcript-viewport \{[^}]*flex: 1/);
  assert.match(workPanelCss, /\.subagent-transcript-jump \{\s*bottom: 8px;/);
  assert.doesNotMatch(workPanelCss, /--st-composer-dock-height/);
  // The wrapper is the scrollport's parent and the control's sibling, and it
  // closes before the composer, so the composer is outside the containing
  // block and the scrollport stays the tab's only scroll owner.
  assert.match(
    tabSource,
    /<div className="subagent-transcript-viewport">\s*<div\s+data-scroll-owner="follow"/,
  );
  // The one remaining live-activity surface is the pinned strip below the
  // viewport: it mounts only the in-flight rows the current slice has not
  // drawn, so a following tail never shows the same row twice. Its runtime
  // behaviour (rendered while running outside the window, retired on
  // tool_end) is covered by scripts/e2e/scoped-subagent-history.tsx, not
  // re-asserted structurally here.
  assert.match(tabSource, /data-testid="subagent-live-activity"/);
  assert.match(tabSource, /units=\{liveActivityUnits\}/);
});

test("the composer footer carries the read-only copy, per locale", () => {
  for (const [locale, source] of [
    ["en", englishCatalogSource],
    ["zh-CN", chineseCatalogSource],
  ]) {
    assert.match(source, /subagentReadOnly: "/);
    assert.match(source, /tabs: \{[^}]*subagent: "/s);
    assert.doesNotMatch(source, /subagentClose/);
  }
});
