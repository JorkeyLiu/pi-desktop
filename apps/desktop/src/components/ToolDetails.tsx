import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  askToolOptionDescription,
  askToolOptionLabel,
} from "@pi-desktop/shared";
import { HighlightedCode } from "./Markdown";
import { LargeTextPreview } from "./LargeTextPreview";
import { IconCircleAlert, IconChevronLeft, IconChevronRight, IconInfo } from "./icons";
import { TooltipButton, cx } from "./ui";
import { toWorkspaceRel } from "../lib/chat-links";
import { useOpenPreviewTarget } from "../hooks/use-preview-target";
import { useChatFileMenu } from "../hooks/use-chat-file-menu";
import { ContextMenu } from "./ContextMenu";
import { useAppStore } from "../stores/app-store";
import { resolveCurrentProjectPath } from "../lib/session-panes";
import { AskToolRichText } from "./AskToolRichText";
import { BlockHead, MoreNote } from "./tool/BlockHead";
import { SCROLL_OWNER_CHAINED } from "../lib/transcript-scroll";
import type { ToolBlock, ToolChip } from "../lib/tool-presentation";
import { createDiffDisplayBudget } from "../lib/diff-display";
import { DiffDisplayLimit, renderDiffLine } from "./DiffText";
import { ToolChecklist } from "./tool/ToolChecklist";
import { ToolDocumentCard } from "./tool/ToolDocumentCard";
import { ToolRawPayload, ToolValueList } from "./tool/ToolValueList";
import { ToolTerminal } from "./tool/ToolTerminal";

/*
 * Renderer for the structured tool presentation (D192).
 *
 * Blocks arrive with a semantic role; this layer owns the translated headings,
 * the copy affordance and the click-to-preview wiring, while the tool-specific
 * cards (terminal, checklist, document, value list, raw payload) live in
 * `components/tool/`. Shared by the transcript tool row and the inline
 * permission card so both read the same way.
 */

const BLOCK_LABEL_KEYS: Record<ToolBlock["role"], string> = {
  content: "chat.toolBlockContent",
  written: "chat.toolBlockWritten",
  command: "chat.toolBlockCommand",
  stdout: "chat.toolBlockStdout",
  stderr: "chat.toolBlockStderr",
  diff: "chat.toolBlockDiff",
  files: "chat.toolBlockFiles",
  matches: "chat.toolBlockMatches",
  details: "chat.toolBlockDetails",
  notice: "chat.toolBlockNotice",
  error: "chat.toolBlockError",
  output: "chat.toolOutput",
  input: "chat.toolInput",
};

function blockCopyText(
  block: ToolBlock,
  t: (key: string) => string,
): string {
  switch (block.kind) {
    case "asktool":
      return block.questions
        .map(({ question, answers }) => `${question}：${answers?.join("、") ?? ""}`)
        .join("\n---\n");
    case "parentMessages":
      return block.messages
        .map(
          (message) =>
            `${message.role === "user" ? t("chat.toolParentUser") : t("chat.toolParentAssistant")}: ${message.content}`,
        )
        .join("\n\n");
    case "code":
      return block.text;
    case "diff":
      return block.copy;
    case "files":
      return block.paths.join("\n");
    case "matches":
      return block.groups
        .flatMap((group) =>
          group.lines.map((line) => `${group.path}:${line.line}: ${line.text}`),
        )
        .join("\n");
    case "fields":
      return block.rows.map((row) => `${row.label}: ${row.value}`).join("\n");
    case "values":
      return block.items.join("\n");
    case "terminal":
      return [block.command, block.stdout, block.stderr]
        .filter((part): part is string => part !== null)
        .join("\n");
    case "todos":
      return block.items
        .map((item) => `[${item.status}] ${item.content}`)
        .join("\n");
    case "document":
      return block.body;
    case "raw":
      return block.text;
    case "image":
      return block.copy;
    case "empty":
      // Nothing matched, so there are no bytes to hand back.
      return "";
    case "note":
      return block.code
        ? `${block.code}: ${block.text}`
        : block.text || (block.labelKey ? t(block.labelKey) : "");
  }
}

/**
 * Read-only review of a completed ask. It follows the pending card's one
 * question at a time so expanding a row never turns a short question into a
 * wall of answers; nothing here can change the recorded result.
 */
function AskToolResult({
  block,
}: {
  block: Extract<ToolBlock, { kind: "asktool" }>;
}) {
  const { t } = useTranslation();
  const [position, setPosition] = useState(0);
  const total = block.questions.length;
  if (total === 0) return null;
  // A stored call can be replaced while its row stays mounted. Clamp instead
  // of reading a question that no longer exists.
  const index = Math.min(position, total - 1);
  const entry = block.questions[index];
  const move = (step: number) =>
    setPosition((current) => Math.min(Math.max(current + step, 0), total - 1));
  const targetLabel = (target: number) =>
    t("askTool.progress", { current: Math.min(Math.max(target, 1), total), total });
  // A recorded answer that matches no preset option label is the user's own
  // text. When the question offered presets, that text joins the options
  // list as its final entry (selected, like a chosen preset): the list then
  // says everything the answer line used to, and the left/right answer row
  // would only repeat it beside the question-number layout it never matched.
  // So a question with presets renders no answer row at all — except a skip,
  // which still needs its hint and grows no pseudo-option. Without presets
  // there is no list to join, so the answer line stays the only record.
  const presetLabels = entry.options?.map(askToolOptionLabel) ?? [];
  const customAnswers =
    entry.options?.length && entry.answers
      ? entry.answers.filter((answer) => !presetLabels.includes(answer))
      : [];

  return (
    <dl className="tool-asktool-results" aria-label={t("askTool.historyTitle")}>
      {total > 1 ? (
        <div className="tool-asktool-nav">
          <span className="asktool-card-progress" role="status" aria-live="polite">
            {t("askTool.progress", { current: index + 1, total })}
          </span>
          <div className="tool-asktool-nav-actions">
            <TooltipButton
              className="asktool-history-nav-prev"
              tooltip={targetLabel(index)}
              ariaLabel={targetLabel(index)}
              disabled={index === 0}
              onClick={() => move(-1)}
            >
              <IconChevronLeft size={14} />
            </TooltipButton>
            <TooltipButton
              className="asktool-history-nav-next"
              tooltip={targetLabel(index + 2)}
              ariaLabel={targetLabel(index + 2)}
              disabled={index === total - 1}
              onClick={() => move(1)}
            >
              <IconChevronRight size={14} />
            </TooltipButton>
          </div>
        </div>
      ) : null}
      <div className="tool-asktool-entry" key={`${index}-${entry.question}`}>
        <dt className="tool-asktool-question">
          <span className="tool-asktool-question-number">
            {t("askTool.questionNumber", { number: index + 1 })}
          </span>
          <span className="tool-asktool-question-copy">
            <AskToolRichText source={entry.question} />
          </span>
        </dt>
        {!entry.options?.length || !entry.answers?.length ? (
        <dd className="tool-asktool-answer">
          <span className="tool-asktool-answer-label">
            {t("askTool.answerLabel")}
          </span>
          <span className="tool-asktool-answer-values">
            {entry.answers?.length ? (
              entry.answers.map((answer, answerIndex) => (
                <span
                  className="tool-asktool-answer-value"
                  key={`${answerIndex}-${answer}`}
                >
                  <AskToolRichText source={answer} />
                </span>
              ))
            ) : (
              <span className="tool-asktool-skipped">{t("askTool.skipped")}</span>
            )}
          </span>
        </dd>
        ) : null}
        {entry.options?.length ? (
          <dd className="tool-asktool-options">
            <ul className="asktool-history-options">
              {entry.options.map((option, optionIndex) => {
                const label = askToolOptionLabel(option);
                const description = askToolOptionDescription(option);
                const selected = entry.answers?.includes(label) ?? false;
                return (
                  <li
                    className={cx("asktool-history-option", selected && "is-selected")}
                    key={`${optionIndex}-${label}`}
                  >
                    <span className="asktool-history-option-copy">
                      <span className="asktool-history-option-label">
                        <AskToolRichText source={label} />
                      </span>
                      {description ? <span className="muted">{description}</span> : null}
                    </span>
                  </li>
                );
              })}
              {customAnswers.map((answer, customIndex) => (
                <li
                  className="asktool-history-option is-selected"
                  key={`custom-${customIndex}-${answer}`}
                >
                  <span className="asktool-history-option-copy">
                    <span className="asktool-history-option-label">
                      <AskToolRichText source={answer} />
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </dd>
        ) : null}
      </div>
    </dl>
  );
}

/** A workspace path list (Glob results, plugin string arrays). */
function FileList({ paths }: { paths: string[] }) {
  const { t } = useTranslation();
  const root = useAppStore((s) => resolveCurrentProjectPath(s));
  const openTarget = useOpenPreviewTarget();
  const { fileMenu, openFileMenu, closeFileMenu } = useChatFileMenu();
  return (
    <div className="tool-file-list">
      {paths.map((path, index) => {
        const rel = toWorkspaceRel(path, root);
        if (!rel) {
          return (
            <span className="tool-file-item" key={`${path}-${index}`}>
              {path}
            </span>
          );
        }
        return (
          <TooltipButton
            type="button"
            className="tool-file-item is-linked"
            key={`${path}-${index}`}
            tooltip={t("chat.previewFile")}
            onClick={() => openTarget({ kind: "file", path: rel })}
            onContextMenu={(event) => openFileMenu(event, { path: rel })}
          >
            {path}
          </TooltipButton>
        );
      })}
      <ContextMenu state={fileMenu} onClose={closeFileMenu} />
    </div>
  );
}

/** Grep hits grouped by file: the path opens, each line keeps its number. */
function MatchList({ block }: { block: Extract<ToolBlock, { kind: "matches" }> }) {
  const { t } = useTranslation();
  const root = useAppStore((s) => resolveCurrentProjectPath(s));
  const openTarget = useOpenPreviewTarget();
  const { fileMenu, openFileMenu, closeFileMenu } = useChatFileMenu();
  return (
    <div className="tool-match-list">
      {block.groups.map((group, index) => {
        const rel = toWorkspaceRel(group.path, root);
        return (
          <div className="tool-match-group" key={`${group.path}-${index}`}>
            {rel ? (
              <TooltipButton
                type="button"
                className="tool-match-path is-linked"
                tooltip={t("chat.previewFile")}
                onClick={() => openTarget({ kind: "file", path: rel })}
                onContextMenu={(event) =>
                  openFileMenu(event, { path: rel })
                }
              >
                {group.path}
              </TooltipButton>
            ) : (
              <span className="tool-match-path">{group.path}</span>
            )}
            {group.lines.map((line, lineIndex) => (
              <div className="tool-match-line" key={`${line.line}-${lineIndex}`}>
                <span className="tool-match-line-no">{line.line}</span>
                <span className="tool-match-line-text">{line.text}</span>
              </div>
            ))}
          </div>
        );
      })}
      <ContextMenu state={fileMenu} onClose={closeFileMenu} />
    </div>
  );
}

/**
 * An empty search or listing: nothing matched, which is the result the call
 * delivered. The card says so in the session language instead of leaving the
 * payload's `count`/`truncated` metadata to stand in for a body.
 */
function EmptyResult({
  block,
}: {
  block: Extract<ToolBlock, { kind: "empty" }>;
}) {
  const { t } = useTranslation();
  return (
    <div className="tool-note is-empty">
      <IconInfo size={13} />
      <span className="tool-note-text">
        {t(
          block.scope === "files"
            ? "chat.toolEmptyFiles"
            : block.scope === "parentMessages"
              ? "chat.toolParentEmpty"
              : "chat.toolEmptyMatches",
        )}
      </span>
    </div>
  );
}

/**
 * The parent messages one `ReadParentConversation` page returned, in the
 * producer's order. Each message is plain text under its own role label —
 * never Markdown or HTML — so a parent's markup, links, or directives stay
 * inert data on the page. Paging and content truncation are stated as the
 * two distinct facts they are; the producer's combined `truncated` flag is
 * never read as either. A v2 fragment page carries one in-page notice
 * saying where the slice sits in its message (first / continuing / final
 * part) — metadata, never part of the copied text — and the
 * earlier-messages notice appears only once the fragment is finished, so
 * a mid-message `hasMore` is never misread as older messages.
 */
function ParentMessages({
  block,
}: {
  block: Extract<ToolBlock, { kind: "parentMessages" }>;
}) {
  const { t } = useTranslation();
  return (
    <div className="tool-parent-messages">
      <div className="tool-parent-message-list" data-scroll-owner={SCROLL_OWNER_CHAINED}>
        {block.messages.map((message, index) => {
          // A v2 fragment page: state plainly where this slice sits in its
          // message. Nothing here is a control — continuation belongs to
          // the next tool call, not to this row.
          const fragment = message.fragment;
          const fragmentKey =
            fragment === undefined
              ? null
              : fragment.start > 0
                ? fragment.end < fragment.total
                  ? "chat.toolParentFragmentMiddle"
                  : "chat.toolParentFragmentLast"
                : fragment.end < fragment.total
                  ? "chat.toolParentFragmentFirst"
                  : "chat.toolParentFragmentWhole";
          return (
            <div className="tool-parent-message" key={`${message.role}-${index}`}>
              <span className="tool-parent-role">
                {t(
                  message.role === "user"
                    ? "chat.toolParentUser"
                    : "chat.toolParentAssistant",
                )}
              </span>
              <pre className="tool-parent-content">{message.content}</pre>
              {fragmentKey ? (
                <div className="tool-parent-notice">{t(fragmentKey)}</div>
              ) : null}
            </div>
          );
        })}
      </div>
      {block.hasMoreOlder ? (
        <div className="tool-parent-notice">{t("chat.toolParentHasMore")}</div>
      ) : null}
      {block.contentTruncated ? (
        <div className="tool-parent-notice">{t("chat.toolParentContentTruncated")}</div>
      ) : null}
    </div>
  );
}

function DiffBlock({ block }: { block: Extract<ToolBlock, { kind: "diff" }> }) {
  const budget = createDiffDisplayBudget();
  return (
    <div className="tool-diff">
      <div className="diff-hunk">
        {block.lines.map((line, index) => {
          const sign =
            line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
          const body = renderDiffLine(sign, line.text, budget);
          if (!body) return null;
          return (
            <div className={cx("diff-line", line.type)} key={index}>
              <span className="diff-line-sign" aria-hidden>
                {body.prefix}
              </span>
              <span className="diff-line-text">{body.text}</span>
            </div>
          );
        })}
      </div>
      <DiffDisplayLimit budget={budget} />
      <MoreNote hidden={block.hidden} />
    </div>
  );
}

/**
 * A note's sentence. A note that carries only a `labelKey` (the parent read's
 * omitted-raw and unparsed-envelope notices) states that localized sentence
 * as its text; a note with its own text keeps printing it verbatim.
 */
function ToolNote({
  block,
}: {
  block: Extract<ToolBlock, { kind: "note" }>;
}) {
  const { t } = useTranslation();
  const text =
    block.text || (block.labelKey ? t(block.labelKey) : "");
  return (
    <div className={cx("tool-note", block.role === "error" && "is-error")}>
      {block.role === "error" ? (
        <IconCircleAlert size={13} />
      ) : (
        <IconInfo size={13} />
      )}
      <span className="tool-note-text">
        {block.code ? `${text} (${block.code})` : text}
      </span>
    </div>
  );
}

function BlockBody({
  block,
  streaming,
  plain,
}: {
  block: ToolBlock;
  streaming: boolean;
  /** No section frame around the body, so a card must label itself. */
  plain: boolean;
}) {
  switch (block.kind) {
    case "asktool":
      // A different recorded call must open at its first question even when
      // the row component itself is reused by the transcript list.
      return (
        <AskToolResult
          block={block}
          key={block.questions.map((entry) => entry.question).join("\u0000")}
        />
      );
    case "code":
      return (
        <LargeTextPreview
          text={block.text}
          followLatest={streaming}
          preClassName={cx("tool-row-content", block.tone === "error" && "is-error")}
          renderPage={(page) =>
            block.highlight ? <HighlightedCode code={page} lang={block.lang} /> : page
          }
        />
      );
    case "diff":
      return <DiffBlock block={block} />;
    case "files":
      return (
        <>
          <FileList paths={block.paths} />
          <MoreNote hidden={block.hidden} />
        </>
      );
    case "matches":
      return (
        <>
          <MatchList block={block} />
          <MoreNote hidden={block.hidden} />
        </>
      );
    case "fields":
      return (
        <dl className="tool-fields" data-scroll-owner={SCROLL_OWNER_CHAINED}>
          {block.rows.map((row) => (
            <div className="tool-field" key={row.label}>
              <dt className="tool-field-label">{row.label}</dt>
              <dd className="tool-field-value">{row.value}</dd>
            </div>
          ))}
        </dl>
      );
    case "values":
      return <ToolValueList block={block} showLabel={plain} />;
    case "terminal":
      return <ToolTerminal block={block} streaming={streaming} />;
    case "todos":
      return <ToolChecklist block={block} />;
    case "document":
      return <ToolDocumentCard block={block} />;
    case "parentMessages":
      return <ParentMessages block={block} />;
    case "raw":
      return <ToolRawPayload block={block} />;
    case "image":
      return <img className="tool-screenshot-image" src={block.src} alt={block.alt} />;
    case "empty":
      return <EmptyResult block={block} />;
    case "note":
      return <ToolNote block={block} />;
  }
}

export function ToolDetailBlocks({
  blocks,
  plain = false,
  streaming = false,
}: {
  blocks: ToolBlock[];
  plain?: boolean;
  streaming?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {blocks.map((block, index) => {
        // Cards that name themselves bypass the generic section frame instead
        // of nesting a second heading above their own: the terminal labels its
        // panes, the document card its title, the raw payload its disclosure
        // summary, the checklist its progress line. An empty result has no
        // bytes to head and no control to offer.
        if (block.kind === "terminal") {
          return (
            <div className="tool-block is-terminal" key={`terminal-${index}`}>
              <ToolTerminal block={block} streaming={streaming} />
            </div>
          );
        }
        if (block.kind === "document") {
          return (
            <div className="tool-block is-document" key={`document-${index}`}>
              <ToolDocumentCard block={block} />
            </div>
          );
        }
        if (block.kind === "raw") {
          return (
            <div className="tool-block is-raw" key={`raw-${index}`}>
              <ToolRawPayload block={block} />
            </div>
          );
        }
        if (block.kind === "todos") {
          // The checklist states its progress and lists its items itself, so
          // it is the whole body: framing it could only draw an empty header
          // row over the progress line — no label to print, and nothing left
          // for that row to hold but a copy control over the list itself.
          return (
            <div className="tool-block is-todos" key={`todos-${index}`}>
              <ToolChecklist block={block} />
            </div>
          );
        }
        const label = block.labelKey
          ? t(block.labelKey)
          : block.label ??
            (block.kind === "asktool"
              ? t("askTool.historyTitle")
              : t(BLOCK_LABEL_KEYS[block.role]));
        return (
          <section
            className={cx(
              "tool-block",
              plain && "is-plain",
              block.kind === "empty" && "is-empty",
            )}
            key={`${block.role}-${block.labelKey ?? block.label ?? index}`}
          >
            {plain ? (
              // A run row's terminal owns the labeled panes, so any other
              // block in that body — an error note, a host notice — keeps its
              // channel name for screen readers instead of a heading the
              // terminal would have had to repeat next to its own.
              <span className="sr-only">{label}</span>
            ) : block.kind === "empty" ||
              (block.kind === "note" && block.labelKey && !block.text) ? null : (
              <BlockHead label={label} copy={blockCopyText(block, t)} />
            )}
            <BlockBody block={block} streaming={streaming} plain={plain} />
          </section>
        );
      })}
    </>
  );
}

const CHIP_LABEL_KEYS: Record<ToolChip["role"], string> = {
  exit: "chat.toolChipExit",
  answered: "chat.toolChipAnswered",
  matches: "chat.toolChipMatches",
  files: "chat.toolChipFiles",
  replacements: "chat.toolChipReplacements",
  truncated: "chat.toolChipTruncated",
  scratch: "chat.toolChipScratch",
  external: "chat.toolChipExternal",
  lines: "chat.toolChipLines",
  parentMessages: "chat.toolChipParentMessages",
  size: "chat.toolChipSize",
};

/** Collapsed-row outcome badges: exit code, hit counts, truncation. */
export function ToolChips({ chips }: { chips: ToolChip[] }) {
  const { t } = useTranslation();
  if (chips.length === 0) return null;
  return (
    <span className="tool-row-chips">
      {chips.map((chip) => (
        <span
          className={cx("tool-chip", chip.role === "exit" && "is-error")}
          key={chip.role}
        >
          {t(CHIP_LABEL_KEYS[chip.role], {
            ...("count" in chip ? { count: chip.count } : {}),
            ...("answered" in chip
              ? { answered: chip.answered, total: chip.total }
              : {}),
            ...("text" in chip
              ? chip.role === "lines"
                ? { range: chip.text }
                : { size: chip.text }
              : {}),
          })}
        </span>
      ))}
    </span>
  );
}
