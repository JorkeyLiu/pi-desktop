import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readComposerSource } from "./helpers/composer-source.mjs";
import { readMainSource } from "./helpers/main-source.mjs";
import { loadStyles } from "./helpers/styles.mjs";
import { readStoreSource } from "./helpers/store-source.mjs";
import { readTranscriptSource } from "./helpers/transcript-source.mjs";
import { readSharedTypesSource } from "./helpers/shared-types-source.mjs";

const stylesSource = await loadStyles();
const transcriptSource = await readTranscriptSource();
const inspectorSource = await readFile(
  new URL("../src/components/ContextUsageInspector.tsx", import.meta.url),
  "utf8",
);
const composerSource = await readComposerSource();
const minimapSource = await readFile(
  new URL("../src/components/ConversationMinimap.tsx", import.meta.url),
  "utf8",
);

test("user turns keep a compact right-aligned plate", () => {
  const userBubbleStyles = stylesSource.match(
    /\.message-row\.user \.message-bubble \{([^}]*)\}/,
  )?.[1];
  assert.ok(userBubbleStyles);
  assert.match(stylesSource, /\.message-row\.user \{\s*justify-content:\s*flex-end;/);
  assert.match(
    stylesSource,
    /\.message-row\.user \.message-col \{[\s\S]*?width:\s*min\(max-content,\s*82%,\s*600px\);[\s\S]*?max-width:\s*min\(82%,\s*600px\);[\s\S]*?align-items:\s*flex-end;/,
  );
  // The wrap constraint lives on the column; the bubble is max-content so a
  // percentage chip cap cannot stretch it to the 82%/600px ceiling.
  assert.match(
    userBubbleStyles,
    /width:\s*max-content;[\s\S]*?max-width:\s*100%;[\s\S]*?background:\s*color-mix\(in oklab,\s*var\(--ds-text-primary\) 8%,\s*transparent\);/,
  );
  assert.doesNotMatch(userBubbleStyles, /var\(--ds-accent\)/);
});

test("fork tools use the branch icon", () => {
  assert.match(transcriptSource, /case "fork":\s*return <IconBranch/);
});

test("tool rows render structured blocks instead of dumping JSON", async () => {
  const detailsSource = await readFile(
    new URL("../src/components/ToolDetails.tsx", import.meta.url),
    "utf8",
  );
  const permissionSource = await readFile(
    new URL("../src/components/PermissionCard.tsx", import.meta.url),
    "utf8",
  );
  // No JSON stringify path is left in either surface.
  assert.doesNotMatch(transcriptSource, /getToolSections|hasToolSections/);
  assert.doesNotMatch(permissionSource, /JSON\.stringify|formatToolValue/);
  assert.match(transcriptSource, /buildToolPresentation\(message, \{\n\s+hideSummaryArg: true,/);
  // Formatting remains lazy and the cached blocks are read only while visible.
  assert.match(transcriptSource, /if \(open && hasDetails && disclosure\.parentVisible &&/);
  assert.match(transcriptSource, /const blocks = open && hasDetails \? presentation\.current\?\.blocks : null/);
  assert.match(transcriptSource, /<ToolChips chips=\{chips\} \/>/);
  assert.match(
    transcriptSource,
    /<ToolDetailBlocks blocks=\{blocks\} plain=\{runHead\} streaming=\{status === "running"\} \/>/,
  );
  assert.match(permissionSource, /<ToolDetailBlocks blocks=\{argBlocks\} \/>/);
  // Code bodies share the transcript highlighter rather than a second cache.
  assert.match(
    detailsSource,
    /block\.highlight \? <HighlightedCode code=\{page\} lang=\{block\.lang\} \/> : page/,
  );
  // Diffs reuse the review card rails; hits and paths open in the work panel.
  assert.match(detailsSource, /className="diff-hunk"/);
  assert.match(detailsSource, /openTarget\(\{ kind: "file", path: rel \}\)/);
});

test("tool block bodies stay bounded and role-coded", () => {
  for (const selector of [
    "\\.tool-row-chips",
    "\\.tool-chip",
    "\\.tool-block \\+ \\.tool-block",
    "\\.tool-diff",
    "\\.tool-fields",
    "\\.tool-block-more",
  ]) {
    assert.match(stylesSource, new RegExp(`${selector}\\s*\\{`), selector);
  }
  // Long payloads scroll inside the row instead of stretching the transcript.
  assert.match(stylesSource, /\.tool-row-content \{[\s\S]*?max-height:\s*260px;/);
  assert.match(
    stylesSource,
    /\.tool-file-list,\s*\.tool-match-list \{[\s\S]*?max-height:\s*260px;[\s\S]*?overflow:\s*auto;/,
  );
  // Stretched <button> paths stay start-aligned; Chromium must not justify
  // the path glyphs across the row (same contract as Grep path headings).
  const fileItem = stylesSource.match(/\.tool-file-item \{([^}]*)\}/)?.[1];
  assert.ok(fileItem);
  assert.match(fileItem, /display:\s*block;/);
  assert.match(fileItem, /width:\s*100%;/);
  // A column flex list with a height cap shrinks every row whose overflow
  // is not visible: the automatic minimum size is zero, so a long result is
  // pressed into a sliver and the paths are clipped away. Rows keep their
  // content height and the list scrolls instead.
  assert.match(fileItem, /flex:\s*none;/);
  // stderr and error notes carry the error hue, host notices stay neutral.
  assert.match(stylesSource, /\.tool-row-content\.is-error \{[\s\S]*?var\(--ds-error\)/);
  assert.match(stylesSource, /\.tool-chip\.is-error \{[\s\S]*?var\(--ds-error\)/);
  assert.match(stylesSource, /\.tool-note\.is-error \{[\s\S]*?var\(--ds-error\)/);
  const note = stylesSource.match(/\.tool-note \{([^}]*)\}/)?.[1];
  assert.ok(note);
  assert.doesNotMatch(note, /--ds-error/);
  // The permission card is a block container now, not a <pre>.
  const permissionArgs = stylesSource.match(/\.permission-card-args \{([^}]*)\}/)?.[1];
  assert.ok(permissionArgs);
  assert.doesNotMatch(permissionArgs, /white-space|font-family/);
});

test("tool details do not add a second visual indent", () => {
  const toolDetailStyles = stylesSource.match(
    /\.tool-row:not\(\.thinking\) > \.tool-row-body \{([^}]*)\}/
  )?.[1];
  assert.ok(toolDetailStyles);
  assert.match(toolDetailStyles, /margin-left:\s*0;/);
  assert.match(toolDetailStyles, /padding-left:\s*0;/);
  // A `Task` call is a card, not a row with a body: it has no second inset to
  // flatten, and its own copy block carries the indentation it needs.
  assert.doesNotMatch(stylesSource, /subagent-topology-node/);
});


/*
 * The width regression this guards: a content-sized `inline-flex` disclosure
 * header stopped at its own label, so a tool call never used the conversation
 * width — it stayed narrower than the prose, ignored the dragged band width,
 * and let a long label overrun the chip. The header row now claims the band at
 * every level, the label ellipsizes, and the caret trails the row.
 */
test("tool-call disclosure headers span the conversation band", () => {
  const header = stylesSource.match(/\n\.tool-activity-header \{([^}]*)\}/)?.[1];
  assert.ok(header);
  assert.match(header, /display:\s*flex;/);
  assert.match(header, /width:\s*100%;/);
  assert.match(header, /min-width:\s*0;/);
  // A chip default (content width) or a max-width cap would freeze the row.
  assert.doesNotMatch(header, /inline-flex|max-width/);

  const label = stylesSource.match(/\n\.tool-activity-label \{([^}]*)\}/)?.[1];
  assert.ok(label);
  assert.match(label, /text-overflow:\s*ellipsis;/);
  assert.match(label, /min-width:\s*0;/);
  assert.match(label, /white-space:\s*nowrap;/);

  const caret = stylesSource.match(/\n\.tool-activity-caret \{([^}]*)\}/)?.[1];
  assert.ok(caret);
  assert.match(caret, /margin-inline-start:\s*auto;/);

  // No level keeps its own width or label override: every disclosure header
  // resolves through the single base row.
  assert.doesNotMatch(
    stylesSource,
    /\.(process-activity-group|turn-process) > \.tool-activity-header[^{]*\{[^}]*width:/,
  );

  // A tool row itself owns the column so no parent display mode can shrink it.
  const row = stylesSource.match(/\n\.tool-row \{([^}]*)\}/)?.[1];
  assert.ok(row);
  assert.match(row, /width:\s*100%;/);
  assert.match(row, /min-width:\s*0;/);
});

test("delegation card copy wraps within its own card", () => {
  const titleRow = stylesSource.match(
    /\.subagent-task-title-row \{([^}]*)\}/,
  )?.[1];
  assert.ok(titleRow);
  assert.match(titleRow, /flex-wrap:\s*wrap;/);

  const title = stylesSource.match(
    /\.subagent-task-title \{([^}]*)\}/,
  )?.[1];
  assert.ok(title);
  assert.match(title, /-webkit-line-clamp:\s*2;/);
  assert.match(title, /overflow-wrap:\s*anywhere;/);
  assert.match(title, /white-space:\s*normal;/);
  assert.doesNotMatch(title, /white-space:\s*nowrap;/);

  // The role reads on its own line under the title: one ellipsized mono slot
  // that never widens the card, inside the stop control's inset.
  const role = stylesSource.match(/\.subagent-task-role \{([^}]*)\}/)?.[1];
  assert.ok(role);
  assert.match(role, /text-overflow:\s*ellipsis;/);
  assert.match(role, /font-family:\s*var\(--font-mono\);/);
  assert.match(role, /padding-right:\s*26px;/);
  const state = stylesSource.match(/\.subagent-task-state \{([^}]*)\}/)?.[1];
  assert.ok(state);
  assert.match(state, /white-space:\s*nowrap;/);

  // The inline running mark is the card's only motion while a child runs, and
  // it holds its slot in every state instead of shifting the status text.
  const spinner = stylesSource.match(/\.subagent-task-spinner \{([^}]*)\}/)?.[1];
  assert.ok(spinner);
  assert.match(spinner, /display:\s*inline-block;/);
  assert.match(
    stylesSource,
    /\.subagent-task-spinner\[data-active="false"\]\s*\{[^}]*visibility:\s*hidden;/,
  );
  assert.doesNotMatch(stylesSource, /\.subagent-task > \.tool-spinner/);

  // The figures the child reported wrap instead of forcing a horizontal scroll,
  // and no card states a step count any more.
  for (const selector of [".subagent-task-metrics"]) {
    const rule = stylesSource.match(
      new RegExp(`${selector.replace(".", "\\.")}[^{]*\\{([^}]*)\\}`),
    )?.[1];
    assert.ok(rule, selector);
    assert.match(rule, /overflow-wrap:\s*anywhere;/);
    assert.match(rule, /white-space:\s*normal;/);
  }
  assert.doesNotMatch(stylesSource, /\.subagent-task-steps/);
});
test("assistant turns stay transparent full-width prose", () => {
  assert.match(
    stylesSource,
    /\.message-row\.assistant \.message-bubble[\s\S]*?background:\s*transparent;/,
  );
  assert.match(
    stylesSource,
    /\.message-row\.assistant[\s\S]*?\.message-col[\s\S]*?width:\s*min\(100%,\s*var\(--chat-prose-max-width,\s*720px\)\);/,
  );
  // D323: the live parent turn stays transparent; no rail, no reserved
  // inset, no whole-turn tile. The tile belongs only to the delegation card.
  assert.doesNotMatch(
    stylesSource,
    /\.message-row\.assistant-turn \.message-col\s*\{[^}]*padding-left:\s*14px/,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.message-row\.assistant-turn \.message-col\s*\{[^}]*border-left/,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.message-row\.assistant-turn\.streaming \.message-col\s*\{[^}]*background:\s*var\(--ds-tile\)/,
  );
  // D323: a delegation raises its own card; the "card" that used to wrap a
  // whole group of them is gone, so no group chrome can re-tile the prose.
  assert.doesNotMatch(stylesSource, /\.tool-activity-group\.has-subagents/);
  assert.match(
    stylesSource,
    /\.subagent-task-card \{[^}]*background: var\(--ds-raised\)/,
  );
});
test("assistant error cards follow the responsive transcript column", () => {
  const errorCard = stylesSource.match(/\n\.message-error \{([^}]*)\}/)?.[1];
  assert.ok(errorCard);
  assert.match(errorCard, /width:\s*100%;/);
  assert.doesNotMatch(errorCard, /max-width\s*:/);
  assert.match(
    stylesSource,
    /\.message-row\.assistant \.message-col,\s*\.message-row\.system \.message-col,\s*\.message-row\.tool \.message-col \{\s*width:\s*min\(100%,\s*var\(--chat-prose-max-width,\s*720px\)\);/,
  );
});

test("decision and outcome cards follow the responsive transcript band", () => {
  const cardRules = [
    stylesSource.match(/\n\.permission-card \{([^}]*)\}/)?.[1],
    stylesSource.match(/\n\.asktool-card \{([^}]*)\}/)?.[1],
  ];
  for (const rule of cardRules) {
    assert.ok(rule);
    assert.match(
      rule,
      /width:\s*min\(100%,\s*var\(--chat-prose-max-width,\s*720px\)\);/,
    );
  }
});

test("transcript density and hover actions are quiet", () => {
  assert.match(stylesSource, /\.message-row \{[\s\S]*?padding:\s*12px 0;/);
  assert.match(
    stylesSource,
    /\.thread-content \{[\s\S]*?padding:\s*20px 32px calc\(var\(--composer-dock-height, 228px\) \+ 16px\);/,
  );
  assert.match(
    stylesSource,
    /\.message-actions \{[\s\S]*?opacity:\s*0;[\s\S]*?\.message-row:hover \.message-actions/,
  );
  assert.match(stylesSource, /\.message-row\.user \.message-actions \{[\s\S]*?justify-content:\s*flex-end;/);
});

test("transcript markup uses dedicated user text and assistant turn surfaces", () => {
  assert.match(transcriptSource, /className="message-user-text selectable"/);
  assert.match(transcriptSource, /streaming \? " streaming" : ""/);
  assert.match(transcriptSource, /CopyButton text=\{message\.content\}/);
  assert.match(transcriptSource, /className=\{`message-row assistant assistant-turn/);
  assert.match(transcriptSource, /CopyButton text=\{content\}/);
});

test("user plaintext preserves hard newlines without forced mid-word breaks", () => {
  assert.match(
    stylesSource,
    /\.message-user-text \{\s*\/\* Preserve hard newlines; wrap long tokens without splitting every CJK glyph\. \*\/\s*white-space:\s*pre-wrap;\s*overflow-wrap:\s*break-word;\s*word-break:\s*normal;/,
  );
  assert.doesNotMatch(stylesSource, /\.message-user-text br \{/);
  // Newlines come from `white-space: pre-wrap`; no manual <br> splitting.
  assert.doesNotMatch(transcriptSource, /user-line-/);
});

test("wrapped user links keep plaintext alignment", () => {
  const userLinkStyles = stylesSource.match(/\.chat-text-link \{([^}]*)\}/)?.[1];
  assert.ok(userLinkStyles);
  assert.match(userLinkStyles, /text-align:\s*start;/);
  assert.match(userLinkStyles, /overflow-wrap:\s*anywhere;/);
});

test("user-message links stay selectable inside the inert button baseline", () => {
  // base.css makes every <button> unselectable, and a class selector outranks
  // that type rule. Without this opt-in a drag across the message skips the
  // URL and copying drops it.
  assert.match(
    stylesSource,
    /button,\s*\[role="button"\],[\s\S]*?\{\s*-webkit-user-select:\s*none;\s*user-select:\s*none;/,
  );
  const userLinkStyles = stylesSource.match(/\.chat-text-link \{([^}]*)\}/)?.[1];
  assert.ok(userLinkStyles);
  assert.match(userLinkStyles, /-webkit-user-select:\s*text;/);
  assert.match(userLinkStyles, /(?<!-webkit-)user-select:\s*text;/);
});

test("user-message file chips reuse the composer chip node", () => {
  assert.match(transcriptSource, /className=\"composer-chip chat-file-chip\"/);
  assert.match(transcriptSource, /composer-chip-name/);
  assert.match(stylesSource, /\.chat-file-chip[\s\S]*?appearance:\s*none/);
  // Definite cap inside the shrink-to-fit plate; `min(100%, 240px)` stretches it.
  assert.match(
    stylesSource,
    /\.message-row\.user \.composer-chip \{[\s\S]*?max-width:\s*240px;/,
  );
});

test("stopping a turn undoes an unanswered prompt or settles the partial reply", async () => {
  const storeSource = await readStoreSource();
  assert.match(storeSource, /const submittedDraft = runtime\.submittedComposerDrafts\.get\(sessionId\)/);
  assert.match(storeSource, /resolveComposerSmartStop\(state\.messages, submittedDraft\)/);
  assert.match(storeSource, /composerPrefill:\s*\{ \.\.\.fullStop\.draft, sessionId \}/);
  assert.match(storeSource, /submittedDraft\?\.resolveAbort\?\.\(true\)/);
  assert.match(storeSource, /submittedDraft\?\.resolveAbort\?\.\(false\)/);
  assert.match(storeSource, /submittedComposerDrafts\.delete\(sessionId\)/);
  assert.match(storeSource, /smartStop\.kind === "restore"/);
  assert.match(storeSource, /status:\s*"aborted" as const/);
  // The undo rewrite starts from the full durable transcript merged with the
  // live rows, never from the renderer's paged, display-capped window (D299).
  assert.match(
    storeSource,
    /const merged = mergeLiveSessionMessages\(fullMessages, get\(\)\.messages\)/,
  );
  assert.match(storeSource, /resolveComposerSmartStop\(merged, submittedDraft\)/);
  // The withdrawal prefers the scoped physical tail cut and only falls back
  // to the full durable rewrite when the host refuses that anchor; either
  // way the draft restore publishes only after the durable write succeeds.
  const durableHelper = storeSource.slice(
    storeSource.indexOf("async function replaceSessionMessagesDurably("),
    storeSource.indexOf("export function createTranscriptSlice"),
  );
  assert.ok(durableHelper.length > 0, "the durable rewrite helper must be present");
  assert.match(durableHelper, /await api\.replaceSessionMessages\(sessionId, kept\);[\s\S]*?return true;/);
  assert.match(durableHelper, /catch \{[\s\S]*?return false;/, "a failed durable rewrite reports failure instead of throwing past the publish gate");
  const tailAttempt = durableHelper.indexOf("await api.deleteSessionTailFrom(sessionId, anchorMessageId);");
  const durableFallback = durableHelper.indexOf("return replaceSessionMessagesDurably(sessionId, kept);");
  assert.ok(tailAttempt >= 0, "the scoped tail cut names its anchor");
  assert.ok(durableFallback > tailAttempt, "the full durable rewrite is only the fallback after the scoped tail cut");
  assert.match(durableHelper, /if \(kept\.length >= merged\.length\) return true;/);
  assert.match(durableHelper, /const anchorMessageId = merged\[kept\.length\]\?\.id;/);
  assert.match(
    storeSource,
    /const withdrawn =\s*fullStop\.kept\.length >= merged\.length \|\|\s*\(await deleteWithdrawnTailDurably\(sessionId, merged, fullStop\.kept\)\)/,
  );
  const publishTest = storeSource.slice(storeSource.indexOf("const withdrawn ="));
  const withdrawnGuard = publishTest.indexOf("if (withdrawn) {");
  const draftPublish = publishTest.indexOf("composerPrefill: { ...fullStop.draft, sessionId }", withdrawnGuard);
  const keptRowsFallthrough = publishTest.indexOf("// The host kept the rows, so the transcript keeps them too");
  assert.ok(
    withdrawnGuard >= 0 && draftPublish > withdrawnGuard && keptRowsFallthrough > draftPublish,
    "on durable failure nothing publishes: the transcript keeps its rows and the stop settles without a restore",
  );
  assert.match(
    storeSource,
    /\.\.\.\(withdrawn\s*\?\s*\{ composerPrefill: \{ \.\.\.fullStop\.draft, sessionId \} \}\s*:\s*\{\}\)/,
    "even after leaving the session mid-write, the prefill publishes only when withdrawn",
  );
  // Settling a partial reply is renderer-only: the runtime's aborted final row
  // (or its checkpoint) is the durable copy, and a rewrite from this snapshot
  // could delete it.
  assert.doesNotMatch(storeSource, /replaceSessionMessages\(sessionId,\s*settled\)/);
  assert.doesNotMatch(storeSource, /replaceSessionMessages\(sessionId,\s*smartStop\.kept\)/);
});

test("delete remains on user turns and is removed from assistant toolbar", async () => {
  const storeSource = await readStoreSource();
  assert.match(storeSource, /deleteMessage:\s*async \(messageId,\s*scope,\s*expectedRevision\)/);
  assert.match(storeSource, /api\.deleteSessionMessages\(\s*sessionId,\s*messageId,\s*scope,\s*expectedRevision,\s*\)/);
  assert.doesNotMatch(storeSource, /replaceSessionMessages\(sessionId,\s*next\)/);
  assert.match(transcriptSource, /deleteMessage\(message\.id, "turn"\)/);
  assert.match(transcriptSource, /chat\.deleteMessage/);
  assert.match(
    transcriptSource,
    /const editableUserMessage = isUser && !isSessionMessage && canEditMessages;/,
  );
  assert.match(transcriptSource, /\{editableUserMessage \? \(/);
  assert.match(stylesSource, /\.copy-btn\.danger:hover/);
});

test("editing a user prompt regenerates it and keeps the old branch reachable", async () => {
  const storeSource = await readStoreSource();
  // Edit lives on the user turn (the prompt is what gets rewritten), not on
  // the assistant answer.
  assert.match(
    transcriptSource,
    /const saved = await editUserMessage\(message\.id, next, attachments\)/,
  );
  assert.match(transcriptSource, /className="message-edit-input-host"/);
  assert.match(transcriptSource, /chat\.editMessage/);
  assert.match(
    transcriptSource,
    /const retryEdit = async \(content: string, attachments: MessageAttachment\[\]\)/,
  );
  assert.match(transcriptSource, /\(!next && !attachments\.length\)\) return;/);
  assert.match(
    transcriptSource,
    /onSubmit=\{\(content, attachments\) => void retryEdit\(content, attachments\)\}/,
  );
  assert.match(transcriptSource, /chat\.retryEdit/);
  assert.match(transcriptSource, /chat\.retryingEdit/);
  assert.doesNotMatch(transcriptSource, /next === editSeed\.trim\(\)/);
  assert.doesNotMatch(transcriptSource, /editAssistantMessage/);
  assert.doesNotMatch(storeSource, /editAssistantMessage/);
  // Slash prompts edit their typed form so the resend re-expands the template.
  assert.match(
    transcriptSource,
    /editSeedContent\(message\.command, message\.content \|\| ""\)/,
  );
  // Same branch mechanics as regenerate, so main archives the replaced turn
  // as a revision the pager can walk back to.
  assert.match(storeSource, /editUserMessage:\s*async \(messageId, content, attachments\)/);
  // The cut is named by message identity: a window offset plus an index into
  // the deduplicated renderer array are different coordinate spaces.
  assert.match(storeSource, /truncateFromMessageId,/);
  assert.match(
    storeSource,
    /const truncateFromMessageId = state\.messages\[userIndex\]\.id/,
  );
  assert.doesNotMatch(storeSource, /truncateBefore:\s*transcriptOffset/);
  assert.match(
    storeSource,
    /editUserMessage\(root\.id, root\.content, root\.attachments\)/,
  );
  assert.match(
    stylesSource,
    /\.message-row\.user \.message-col:has\(\.message-edit\)/,
  );
  assert.match(
    stylesSource,
    /\.message-edit \{[\s\S]*?background:\s*var\(--ds-tile-deep\);[\s\S]*?box-shadow:\s*none;/,
  );
  assert.match(
    stylesSource,
    /\.message-edit:focus-within \{[\s\S]*?box-shadow:\s*inset/,
  );
  assert.match(transcriptSource, /className="message-edit-cancel"/);
  assert.match(transcriptSource, /className="message-edit-submit"/);
});

test("message toolbars are icon-only with hover tooltips", () => {
  // No worded chips in the toolbar: labels ride on tooltip + aria-label.
  assert.doesNotMatch(
    transcriptSource,
    /<span>\{(?:forkLabel|retryLabel|editLabel|copyLabel)\}<\/span>/,
  );
  for (const label of ["editLabel", "deleteLabel"]) {
    assert.ok(
      transcriptSource.includes(`ariaLabel={${label}}`),
      `${label} needs an aria-label`,
    );
    assert.ok(
      transcriptSource.includes(`tooltip={${label}}`),
      `${label} needs a hover tooltip`,
    );
  }
  for (const key of ["chat.forkResponse", "chat.retry"]) {
    assert.match(transcriptSource, new RegExp(`ariaLabel=\\{t\\("${key}"\\)\\}`));
    assert.match(transcriptSource, new RegExp(`tooltip=\\{t\\("${key}"\\)\\}`));
  }
  assert.ok(transcriptSource.includes("label={copyLabel}"));
  assert.match(transcriptSource, /className="copy-btn icon"/);
  assert.match(transcriptSource, /tooltip=\{t\("chat\.forkResponse"\)\}/);
  assert.match(transcriptSource, /import \{ TooltipButton \} from "\.\.\/\.\.\/\.\.\/components\/ui"/);
  assert.match(transcriptSource, /<TooltipButton/);
  assert.match(stylesSource, /\.ui-tooltip\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(stylesSource, /\.ui-tooltip\s*\{[\s\S]*?z-index:\s*1000;/);
  assert.match(stylesSource, /\.ui-tooltip\s*\{[\s\S]*?transform:\s*translate\(-50%,\s*-100%\)/);
  // Worded surfaces (error details) keep their label.
  assert.match(transcriptSource, /withLabel/);
});

test("streaming assistant turns hide answer copy until idle", () => {
  assert.ok(transcriptSource.includes("{complete && actionMessage ? ("));
  assert.ok(
    transcriptSource.includes(
      '<CopyButton text={content} label={t("chat.copy")} />',
    ),
  );
});

test("assistant context inspector keeps a compact summary and retry action wired", () => {
  assert.match(transcriptSource, /function MessageMeta/);
  assert.match(transcriptSource, /message-meta-chip/);
  assert.doesNotMatch(transcriptSource, /ContextUsageInspector/);
  // The per-turn estimated TPS chip is gone: one session average lives in
  // the context inspector, and the turn meta keeps the model chip only.
  assert.doesNotMatch(transcriptSource, /showThroughput/);
  assert.match(composerSource, /latest-turn-context/);
  assert.match(composerSource, /latestTurnContextInspector/);
  assert.match(composerSource, /sessionCompactions/);
  assert.match(inspectorSource, /export function ContextUsageInspector/);
  assert.match(inspectorSource, /className="context-inspector"/);
  assert.match(inspectorSource, /chat\.usageTools/);
  assert.match(inspectorSource, /aggregateToolTokenUsage/);
  assert.match(inspectorSource, /context-inspector-summary/);
  assert.match(inspectorSource, /context-inspector-summary-row/);
  assert.match(inspectorSource, /chat\.usageToolsSummary/);
  assert.match(inspectorSource, /context-inspector-kpis/);
  assert.match(inspectorSource, /useSessionTiming/);
  assert.match(inspectorSource, /chat\.usageSessionTime/);
  assert.match(inspectorSource, /chat\.usageNetworkRequest/);
  assert.match(inspectorSource, /chat\.usageModelResponse/);
  assert.match(inspectorSource, /chat\.usageToolCalls/);
  assert.match(inspectorSource, /networkRequestPercent/);
  assert.match(inspectorSource, /toolCallPercent/);
  assert.match(inspectorSource, /context-inspector-window-percent/);
  assert.match(inspectorSource, /chat\.usageContextLeft/);
  assert.match(inspectorSource, /chat\.usageThroughput/);
  assert.match(inspectorSource, /calculateCacheRate/);
  assert.match(inspectorSource, /chat\.usageCacheRate/);
  assert.match(inspectorSource, /contextOccupancyTokens\(usage\)/);
  assert.match(inspectorSource, /providerUsage\.cacheReadTokens/);
  assert.doesNotMatch(inspectorSource, /turnUsage\.cacheReadTokens/);
  assert.match(inspectorSource, /portalToBody\(popover\)/);
  assert.match(inspectorSource, /getBoundingClientRect\(\)/);
  assert.match(inspectorSource, /addEventListener\("scroll", handleViewportChange, true\)/);
  assert.match(inspectorSource, /ResizeObserver\(updatePopoverPosition\)/);
  assert.match(inspectorSource, /aria-controls=\{open \? panelId : undefined\}/);
  assert.match(transcriptSource, /retryAssistantMessage/);
  assert.match(transcriptSource, /chat\.retry/);
  assert.match(stylesSource, /\.context-inspector-ring-progress/);
  assert.match(stylesSource, /\.context-inspector-ring-value/);
  assert.match(stylesSource, /\.context-inspector-summary/);
  assert.match(stylesSource, /\.context-inspector-summary-values/);
  assert.doesNotMatch(
    stylesSource,
    /\.context-inspector-(window|kpis|summary|compaction)[^{]*\{[^}]*border-top:/,
  );
  assert.doesNotMatch(inspectorSource, /context-inspector-source-badge/);
  assert.doesNotMatch(inspectorSource, /context-inspector-tool-meta/);
  assert.doesNotMatch(stylesSource, /\.context-inspector-meter\s*\{/);
  assert.doesNotMatch(stylesSource, /\.context-inspector-source-badge/);
  assert.doesNotMatch(stylesSource, /\.context-inspector-tool-/);
  assert.match(
    stylesSource,
    /\.context-inspector-popover\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?z-index:\s*60;/,
  );
  assert.match(stylesSource, /\.context-inspector-popover\.is-open/);
});

test("context inspector keeps generation speed completion-only", () => {
  assert.doesNotMatch(inspectorSource, /useLiveElapsedMs|usageThroughputLive/);
  assert.doesNotMatch(transcriptSource, /useLiveElapsedMs|usageThroughputLive/);
  assert.doesNotMatch(transcriptSource, /assistantTurnStreamingMessage/);
  assert.doesNotMatch(stylesSource, /message-meta-live-rate|live-rate-pulse/);
});

test("context inspector panel opens on click, not hover (D225)", () => {
  // The trigger toggles; pointer enter/leave and focus/blur no longer open or
  // close the panel, so no hover-grace timer is needed.
  assert.match(inspectorSource, /onClick=\{toggleInspector\}/);
  assert.match(inspectorSource, /aria-haspopup="dialog"/);
  assert.match(inspectorSource, /role="dialog"/);
  assert.doesNotMatch(inspectorSource, /onPointerEnter=\{(openInspector|cancelClose)\}/);
  assert.doesNotMatch(inspectorSource, /onPointerLeave=\{scheduleClose\}/);
  assert.doesNotMatch(inspectorSource, /onFocus=\{openInspector\}/);
  assert.doesNotMatch(inspectorSource, /closeTimerRef/);
  // Explicit dismissal: outside pointerdown and Escape, which refocuses.
  assert.match(
    inspectorSource,
    /addEventListener\("pointerdown", handlePointerDown, true\)/,
  );
  assert.match(inspectorSource, /event\.key !== "Escape"/);
  assert.match(inspectorSource, /triggerRef\.current\?\.focus\(\)/);
});

test("regenerate rewrites the current turn instead of appending", async () => {
  const storeSource = await readStoreSource();
  const mainSource = await readMainSource();
  const protocolSource = await readFile(
    new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
    "utf8",
  );
  // The cut is named by message identity: a window offset plus an index into
  // the deduplicated renderer array are different coordinate spaces.
  assert.match(storeSource, /truncateFromMessageId,/);
  assert.match(
    storeSource,
    /const truncateFromMessageId = state\.messages\[userIndex\]\.id/,
  );
  assert.doesNotMatch(storeSource, /truncateBefore:\s*transcriptOffset/);
  assert.match(storeSource, /messages:\s*kept/);
  assert.match(mainSource, /session\.replaceMessages/);
  assert.match(mainSource, /agent\.disposeSession/);
  assert.match(mainSource, /truncateFromMessageId/);
  // The host resolves the boundary against its own transcript, and an
  // unresolvable identity is rejected instead of truncating at a guessed position.
  assert.match(
    mainSource,
    /"session\.truncateFrom",\s*\{\s*sessionId:\s*req\.sessionId/,
  );
  assert.doesNotMatch(
    mainSource,
    /resolveTranscriptTruncation|truncation\.kind === "unknown-message"/,
  );
  assert.match(protocolSource, /sessionReplaceMessages/);
});

test("conversation minimap hides until content overflows one viewport", () => {
  assert.match(minimapSource, /OVERFLOW_EPSILON_PX/);
  assert.match(
    minimapSource,
    /scrollHeight - el\.clientHeight > OVERFLOW_EPSILON_PX/,
  );
  // D269: overflow still gates a fully loaded transcript, but withheld earlier
  // history keeps the outline (and its continuation control) reachable.
  assert.match(
    minimapSource,
    /!shouldRenderConversationMinimap\(\{[\s\S]*?markerCount: markers\.length,[\s\S]*?overflows,[\s\S]*?hasEarlier,[\s\S]*?\}\)/,
  );
  assert.match(
    minimapSource,
    /window\.addEventListener\("resize", scheduleResize\)/,
  );
  // Content resizes settle instead of measuring per token: the settle timer
  // restarts on each fire, the 1s cap starts at the first unmeasured resize
  // and is not restarted, and window resize still measures directly.
  assert.match(minimapSource, /const CONTENT_SETTLE_MS = 250;/);
  assert.match(minimapSource, /const CONTENT_MAX_WAIT_MS = 1000;/);
  assert.match(minimapSource, /new ResizeObserver\(scheduleContentSettle\)/);
  assert.match(
    minimapSource,
    /const scheduleContentSettle = \(\) => \{[\s\S]*?if \(contentSettleTimer\) clearTimeout\(contentSettleTimer\);[\s\S]*?contentSettleTimer = setTimeout\(runContentMeasure, CONTENT_SETTLE_MS\);[\s\S]*?contentMaxWaitTimer \?\?= setTimeout\(runContentMeasure, CONTENT_MAX_WAIT_MS\);[\s\S]*?\};/,
    "the settle window restarts per fire while the max wait is set once and never reset",
  );
  assert.match(
    minimapSource,
    /const runContentMeasure = \(\) => \{[\s\S]*?clearContentTimers\(\);[\s\S]*?scheduleResize\(\);[\s\S]*?\};/,
    "a settle/cap firing runs the same direct measure as a window resize",
  );
  assert.doesNotMatch(
    minimapSource,
    /contentMaxWaitTimer = setTimeout/,
    "the cap must not be restarted by later content fires",
  );
  assert.match(minimapSource, /updateOverflow/);
});

test("thread scroll reserves stable gutters before overflow appears", () => {
  assert.match(
    stylesSource,
    /\.thread-scroll\s*\{[\s\S]*?overflow:\s*auto;[\s\S]*?scrollbar-gutter:\s*stable;/,
  );
});

test("conversation minimap stays centered below titlebar at high density", () => {
  assert.match(
    minimapSource,
    /"--minimap-marker-count": markers\.length/,
  );
  assert.match(
    stylesSource,
    /\.minimap-rail \{[\s\S]*?top:\s*var\(--ds-toolbar-height\);[\s\S]*?bottom:\s*calc\(var\(--composer-dock-height, 200px\) \+ 16px\);[\s\S]*?justify-content:\s*center;/,
  );
  assert.match(
    stylesSource,
    /\.minimap-rail \{[\s\S]*?gap:\s*clamp\([\s\S]*?var\(--minimap-marker-count\)[\s\S]*?-webkit-app-region:\s*no-drag;/,
  );
  assert.match(
    stylesSource,
    /\.minimap-marker \{[\s\S]*?min-height:\s*0;/,
  );
  assert.match(
    stylesSource,
    /\.minimap-marker::before \{[\s\S]*?height:\s*min\(2px,\s*100%\);/,
  );
});

test("regenerate history pager and stable revision family are wired", async () => {
  const storeSource = await readStoreSource();
  const mainSource = await readMainSource();
  const sharedSource = await readSharedTypesSource();
  assert.match(transcriptSource, /message-revision-pager/);
  assert.match(transcriptSource, /activateMessageRevision/);
  assert.match(transcriptSource, /chat\.revisionPager/);
  assert.match(
    transcriptSource,
    /const showRevisionPager = editableUserMessage && revisionCount > 1;/,
  );
  assert.match(
    transcriptSource,
    /activateMessageRevision\(message\.id, Math\.max\(1, activeRevision - 1\)\)/,
  );
  assert.doesNotMatch(transcriptSource, /showRevisionPagerHere|revisionOwner/);
  assert.match(stylesSource, /\.message-revision-pager/);
  assert.doesNotMatch(
    stylesSource,
    /\.message-actions:has\(\.message-revision-pager\)[\s\S]*?opacity:\s*1/,
  );
  assert.match(storeSource, /revisionRootId \|\| root\.id/);
  assert.match(storeSource, /activateSessionRevision/);
  assert.match(mainSource, /session\.saveRevision/);
  assert.match(mainSource, /revisionRootId/);
  assert.match(mainSource, /revisionCount: revision\.revisionCount/);
  assert.match(
    mainSource,
    /truncate regenerate transcript failed[\s\S]*?throw error;/,
  );
  assert.match(sharedSource, /revisionRootId\?: string/);
  assert.match(sharedSource, /MessageRevisionSummary/);
});

test("an asktool history answer reads at the tool-detail size", () => {
  const results = stylesSource.match(/\n\.tool-asktool-results \{([^}]*)\}/)?.[1];
  assert.ok(results);
  // The history block states its size once, on its own container, so the
  // question, its label, the answers and the skip read at the same `--text-sm`
  // size as the tool-detail blocks beside them.
  assert.match(results, /font-size:\s*var\(--text-sm\);/);
  for (const rule of [
    stylesSource.match(/\n\.tool-asktool-question-copy \{([^}]*)\}/)?.[1],
    stylesSource.match(
      /\n\.tool-asktool-question-number,\s*\.tool-asktool-answer-label \{([^}]*)\}/,
    )?.[1],
    stylesSource.match(/\n\.tool-asktool-answer-value \{([^}]*)\}/)?.[1],
    stylesSource.match(/\n\.tool-asktool-skipped \{([^}]*)\}/)?.[1],
  ]) {
    assert.ok(rule);
    // No child states a size of its own, so the container's inheritance is the
    // only rule that decides it.
    assert.doesNotMatch(rule, /font-size\s*:/);
  }
  // The pending card keeps its own typography: its rules are named
  // `.asktool-*`, so the history container can never reach them.
  const liveNumber = stylesSource.match(/\n\.asktool-question-number \{([^}]*)\}/)?.[1];
  assert.ok(liveNumber);
  assert.match(liveNumber, /font-size:\s*var\(--text-xs\);/);
});
