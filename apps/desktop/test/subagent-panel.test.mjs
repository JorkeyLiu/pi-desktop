import { readAppSource, readStoreSource, readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const tabSource = await readFile(
  new URL("../src/components/workpanel/SubagentTranscriptTab.tsx", import.meta.url),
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
  // Nothing to read until the call reports its delegation, so an empty card
  // stays disabled rather than opening a tab with no transcript behind it.
  assert.match(
    transcriptSource,
    /const canOpen =\s*localToolsAllowed &&\s*\(Boolean\(delegationId\) \|\| \(delegate\?\.items\.length \?\? 0\) > 0\);/,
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
  assert.match(tabSource, /buildSubagentTranscript\(history\.transcriptMessages, activeDelegationId, \{ statuses \}\)/);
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
  // The footer is a compact model/reasoning strip with no field or control
  // that could steer or continue the child from the user side; the parent
  // model owns those moves through its own Task tools. Its right end (the
  // former composer stop slot) carries only the chain-latest child's
  // compact emergency stop while it runs.
  assert.match(tabSource, /<footer className="subagent-transcript-footer" data-testid="subagent-panel-footer">/);
  assert.match(tabSource, /<div className="subagent-transcript-footer-binding">/);
  assert.match(tabSource, /subagent-transcript-model-static/);
  assert.doesNotMatch(tabSource, /<Textarea/);
  assert.doesNotMatch(tabSource, /subagentReadOnly|readonlyReason/);
  assert.doesNotMatch(tabSource, /subagent-transcript-model-picker/);
  assert.match(tabSource, /delegateModelId\(result\)/);
  assert.match(tabSource, /delegateThinkingLevel\(result\)/);
  // No user-direct send/continue survives and the tab calls no stop API
  // itself: it mounts the shared stop button (exactly one chain-latest id)
  // in the footer, with no shared composer editor restored around it.
  assert.doesNotMatch(tabSource, /api\.(steerSubagent|continueSubagent|stopSubagents)\(/);
  assert.match(
    tabSource,
    /<SubagentStopButton delegationId=\{activeDelegationId\} running compact \/>/,
  );
  assert.doesNotMatch(
    tabSource,
    /captureSteerIdentity|captureContinueIdentity|shouldShowSubagentContinue|shouldClearSteerDraft|subagentSteerBlockedReason/,
  );
  assert.doesNotMatch(tabSource, /subagentChainInstantiated/);
  assert.doesNotMatch(tabSource, /ComposerShell|ComposerInput|ComposerImageStrip|ComposerSendButton/);
  assert.doesNotMatch(tabSource, /useComposerTextDraft|useComposerImageAttachments/);
  assert.doesNotMatch(tabSource, /panel\.subagentStale/);
  assert.doesNotMatch(tabSource, /panel\.subagentNoInstance/);
  assert.doesNotMatch(tabSource, /sendPrompt\(/);
  // The compact footer keeps the binding visible without a composer box.
  assert.doesNotMatch(workPanelCss, /\.subagent-transcript-composer/);
  assert.match(workPanelCss, /\.subagent-transcript-footer \{/);
  assert.match(workPanelCss, /\.subagent-transcript-footer-binding \{/);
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
    /useFollowScroll\(\{\s*repinRequiresGesture: true,\s*loadedEndIsLatest,?\s*\}\)/,
  );
  assert.match(tabSource, /const loadedEndIsLatest = useCallback\(\(\) => !hasMoreAfterRef\.current/);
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
  // Live activity is part of the same transcript turn list: no independent
  // live-activity section renders beside the rows.
  assert.doesNotMatch(tabSource, /liveActivityUnits/);
  assert.doesNotMatch(tabSource, /subagent-transcript-live-activity/);
});

test("the compact footer needs no read-only copy, per locale", () => {
  for (const [locale, source] of [
    ["en", englishCatalogSource],
    ["zh-CN", chineseCatalogSource],
  ]) {
    assert.doesNotMatch(source, /subagentReadOnly/);
    assert.match(source, /tabs: \{[^}]*subagent: "/s);
    assert.doesNotMatch(source, /subagentClose/);
  }
});
