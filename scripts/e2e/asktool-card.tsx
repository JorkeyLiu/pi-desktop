/**
 * Real React/Chromium regression for the compact AskTool card.
 *
 * The compact layout moved the skip / next / submit buttons from a bottom
 * action row into the card header, which changed DOM order and therefore the
 * keyboard Tab sequence. This probe mounts the production `AskToolCard`
 * against the real store slice with a stubbed `api.resolveAskTool` and walks
 * the user-visible paths: the new header action order, select → next →
 * submit, skip → submit, decline-all, and a custom answer.
 *
 * Scenario: E2E-ASKTOOL-compact-card-interaction. It also pins the compact
 * question block: a multi-paragraph question body stays one stacked text
 * column rather than lining its blocks up in a row.
 *
 * The second half covers the transcript history row of a completed ask: the
 * collapsed row must name the tool in the session language, state the short
 * description the model wrote for the call, and state how many questions were
 * answered; one row without a description must state no hint at all. Clicking a
 * row must reveal the current question with its answer, all original options,
 * and left/right arrows to review the rest without changing them. It runs in
 * English and in zh-CN, including a namespaced `functions.asktool` call, and
 * checks navigation boundaries, the localized progress, and a copy of the
 * whole history from every step.
 */
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en, zhCN } from "@pi-desktop/i18n";
import { MAX_ASK_TOOL_QUESTION_CHARS } from "../../packages/shared/src/types/agent";
import { AskToolCard } from "../../apps/desktop/src/components/AskToolCard";
import { ToolRow } from "../../apps/desktop/src/features/chat/transcript/ToolRow";
import { TranscriptDisclosureProvider } from "../../apps/desktop/src/features/chat/transcript/disclosure";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const SESSION_ID = "asktool-card";

declare global {
  var asktoolCardProbe: () => Promise<unknown>;
}
function assert(value: unknown, label: string): asserts value {
  if (!value) throw new Error(`AskTool card: ${label}`);
}

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (predicate()) return;
    await frame();
  }
  throw new Error(`AskTool card never settled: ${label}`);
}

type FixtureQuestion = {
  question: string;
  options: Array<{ label: string; description: string }>;
};

type HistoryQuestion = {
  question: string;
  options: Array<string | { label: string; description?: string }>;
  multiSelect?: boolean;
};
type HistoryAnswer = string[] | null;

function askRequest(requestId: string, questions: FixtureQuestion[]) {
  return {
    sessionId: SESSION_ID,
    requestId,
    toolCallId: `tool-${requestId}`,
    questions,
  };
}

const QUESTIONS: FixtureQuestion[] = [
  {
    question: "Which upgrade path?",
    options: [
      { label: "alpha", description: "First choice" },
      { label: "beta", description: "Second choice" },
    ],
  },
  {
    question: "Allow rollback?",
    options: [{ label: "gamma", description: "Third choice" }],
  },
];

// A question body with several markdown blocks must render as stacked
// paragraphs. The compact header row once made every block a flex item, so
// the blocks lined up side by side and every sentence wrapped inside a column.
const MULTI_BLOCK_QUESTION: FixtureQuestion = {
  question:
    "The old host 124.71.12.42 is unreachable and the new database is empty, so nothing has been restored yet.\n\nThe S3 bucket still holds every page file, so a rebuild can recover the HTML body plus its title.",
  options: [{ label: "delta", description: "Fourth choice" }],
};

const LONG_QUESTIONS: FixtureQuestion[] = [
  {
    question: `First long question\n\n${Array.from(
      { length: 24 },
      (_, index) => `First prompt paragraph ${index + 1} keeps enough text in the card to require its own scroll area.`,
    ).join("\n\n")}`,
    options: [{ label: "Continue", description: "Move to the next question" }],
  },
  {
    question: `Second long question\n\n${Array.from(
      { length: 24 },
      (_, index) => `Second prompt paragraph ${index + 1} keeps enough text in the card to require its own scroll area.`,
    ).join("\n\n")}`,
    options: [{ label: "Submit", description: "Finish the request" }],
  },
];

const MAX_LENGTH_QUESTION: FixtureQuestion = {
  question: "q".repeat(MAX_ASK_TOOL_QUESTION_CHARS),
  options: [{ label: "continue", description: "Proceed with the selected choice." }],
};

// A completed ask as the transcript persists it: the questions the model
// asked, their options, and one answer per question (`null` for a skip). The
// first question carries Markdown so the expanded card's rendering can be
// checked independently of the call's plain-text display summary.
const HISTORY_QUESTIONS: HistoryQuestion[] = [
  {
    question: "Which **deployment** target?",
    options: [
      { label: "Web", description: "Runs in a browser" },
      { label: "Desktop", description: "Installed on your computer" },
    ],
  },
  {
    question: "Which platforms should be supported?",
    options: [
      { label: "macOS", description: "Apple desktop" },
      "Windows",
      "Linux",
    ],
    multiSelect: true,
  },
  { question: "Should beta updates be enabled?", options: ["Yes", "No"] },
];
// One answer per question, in the order they were asked: the second question
// was multi-select, and the third was skipped.
const HISTORY_ANSWERS: HistoryAnswer[] = [
  ["Desktop"],
  ["macOS", "Linux"],
  null,
];
// The display-only summary the model wrote for the call. It is the collapsed
// row's hint in every locale, because it is the model's text, not a string the
// row derives from the first question.
const HISTORY_DESCRIPTION = "Choose the deployment target";

function askHistoryMessage(
  id: string,
  toolName: string,
  description: string | null = HISTORY_DESCRIPTION,
  questions: HistoryQuestion[] = HISTORY_QUESTIONS,
  answers: HistoryAnswer[] = HISTORY_ANSWERS,
) {
  return {
    id,
    role: "tool" as const,
    content: "",
    createdAt: "2026-10-09T00:00:00.000Z",
    status: "complete" as const,
    toolName,
    toolCallId: `tool-${id}`,
    toolStatus: "success" as const,
    // The call's own display metadata: present in the ordinary row, absent in
    // the legacy row below that proves a missing summary states no hint.
    toolArgs: description
      ? { description, questions }
      : { questions },
    toolResult: {
      content: [
        {
          type: "text",
          text: questions.map(
            (entry, index) =>
              `${entry.question}：${(answers[index] ?? []).join("、")}`,
          ).join("\n---\n"),
        },
      ],
      details: { questions, answers },
    },
  };
}

export async function asktoolCardProbe() {
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const initial = useAppStore.getState();
  const originalResolve = api.resolveAskTool;
  const resolutions: Array<{ requestId: string; answers: unknown }> = [];
  api.resolveAskTool = (async (resolution: {
    requestId: string;
    answers: unknown;
  }) => {
    resolutions.push(resolution);
    return { ok: true };
  }) as typeof api.resolveAskTool;
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;overflow:auto;background:#141414";
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => errors.push(error),
  });
  // The history row is a second root so the card under test above it stays
  // mounted while the transcript row renders the same persisted result.
  let historyHost: HTMLElement | null = null;
  let historyRoot: ReturnType<typeof createRoot> | null = null;
  const element = <T extends HTMLElement = HTMLElement>(
    selector: string,
  ): T => {
    const found = host.querySelector<T>(selector);
    assert(found, `missing ${selector}`);
    return found as T;
  };
  const options = () =>
    [...host.querySelectorAll<HTMLButtonElement>(".asktool-option")].filter(
      (button) => !button.classList.contains("asktool-custom-option"),
    );
  const headerButtons = () => ({
    decline: element<HTMLButtonElement>(".asktool-decline"),
    skip: element<HTMLButtonElement>(
      ".asktool-card-header-actions .btn-ghost",
    ),
    primary: element<HTMLButtonElement>(
      ".asktool-card-header-actions .btn-primary",
    ),
  });
  // Fixture question bodies (not translated strings) identify the current
  // question independent of the active locale.
  const questionText = () =>
    element(".asktool-question").textContent ?? "";
  const mount = (requestId: string, questions: FixtureQuestion[] = QUESTIONS) => {
    const request = askRequest(requestId, questions);
    useAppStore.setState({
      pendingAsks: { [SESSION_ID]: [request] },
    });
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <AskToolCard key={requestId} request={request} />
        </I18nextProvider>,
      ),
    );
    return request;
  };
  // The copy control is the only way to prove that reviewing one question at
  // a time did not trim the clipboard payload to the visible question. Keep
  // the descriptor outside the try so the probe restores it in every path.
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
  let lastHistorySnapshot: unknown = null;
  try {
    mount("ask-dom");
    await until(
      () => options().length === QUESTIONS[0]!.options.length,
      "first question options mount",
    );

    // The header carries every confirmation affordance now that the bottom
    // action row is gone, so Tab reaches them in this exact DOM order.
    assert(
      host.querySelector(".asktool-card-actions") === null,
      "the legacy bottom action row is gone",
    );
    const tabbables = [...host.querySelectorAll("button")];
    const orderOf = (selector: string) =>
      tabbables.findIndex((node) => node.matches(selector));
    const declineAt = orderOf(".asktool-decline");
    const skipAt = orderOf(
      ".asktool-card-header-actions .btn-ghost",
    );
    const primaryAt = orderOf(
      ".asktool-card-header-actions .btn-primary",
    );
    const firstOptionAt = orderOf(
      ".asktool-options .asktool-option",
    );
    assert(
      declineAt !== -1 && skipAt !== -1 && primaryAt !== -1,
      "header actions mount",
    );
    assert(
      declineAt < skipAt && skipAt < primaryAt,
      `header Tab order is decline, skip, next (saw ${declineAt}, ${skipAt}, ${primaryAt})`,
    );
    assert(
      primaryAt < firstOptionAt,
      "header actions tab before the options",
    );

    // Flow A: select → next → answer → submit.
    flushSync(() => options()[0]!.click());
    assert(
      options()[0]!.classList.contains("selected"),
      "the clicked option is selected",
    );
    assert(
      questionText().includes("Which upgrade path?"),
      "the card starts on question 1",
    );
    flushSync(() => headerButtons().primary.click());
    await until(
      () => questionText().includes("Allow rollback?"),
      "next advances to question 2",
    );
    flushSync(() => options()[0]!.click());
    flushSync(() => headerButtons().primary.click());
    await until(() => resolutions.length === 1, "submit resolves the ask");
    assert(
      resolutions[0]!.requestId === "ask-dom",
      "the resolution carries the request id",
    );
    assert(
      JSON.stringify(resolutions[0]!.answers) ===
        JSON.stringify([["alpha"], ["gamma"]]),
      `select/next/submit answers survive, saw ${JSON.stringify(resolutions[0]!.answers)}`,
    );

    // Flow B: skip the first question, answer the second, submit.
    mount("ask-skip");
    await until(() => options().length > 0, "skip flow mounts");
    flushSync(() => headerButtons().skip.click());
    await until(
      () => questionText().includes("Allow rollback?"),
      "skip advances to question 2",
    );
    flushSync(() => options()[0]!.click());
    flushSync(() => headerButtons().primary.click());
    await until(() => resolutions.length === 2, "skip flow resolves");
    assert(
      JSON.stringify(resolutions[1]!.answers) ===
        JSON.stringify([null, ["gamma"]]),
      `skip records a null answer, saw ${JSON.stringify(resolutions[1]!.answers)}`,
    );

    // Flow C: decline everything from the header.
    mount("ask-decline");
    await until(() => options().length > 0, "decline flow mounts");
    flushSync(() => headerButtons().decline.click());
    await until(() => resolutions.length === 3, "decline resolves");
    assert(
      JSON.stringify(resolutions[2]!.answers) ===
        JSON.stringify([null, null]),
      `decline-all nulls every answer, saw ${JSON.stringify(resolutions[2]!.answers)}`,
    );

    // Flow D: a custom answer still flows through the header submit.
    mount("ask-custom");
    await until(() => options().length > 0, "custom flow mounts");
    flushSync(() =>
      element(".asktool-custom-option").click(),
    );
    const input = element<HTMLInputElement>(".asktool-custom-input");
    // Bypass React's instance value tracker: a plain assignment updates the
    // tracker too, so the input event would read as unchanged and onChange
    // would never fire. The prototype setter leaves the tracker behind.
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    nativeValueSetter.call(input, "my reason");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await frame();
    flushSync(() => headerButtons().primary.click());
    await until(
      () => questionText().includes("Allow rollback?"),
      "custom answer advances to question 2",
    );
    flushSync(() => options()[0]!.click());
    flushSync(() => headerButtons().primary.click());
    await until(() => resolutions.length === 4, "custom flow resolves");
    assert(
      JSON.stringify(resolutions[3]!.answers) ===
        JSON.stringify([["my reason"], ["gamma"]]),
      `custom text survives, saw ${JSON.stringify(resolutions[3]!.answers)}`,
    );

    // Flow E: a multi-block question body keeps its blocks stacked in the
    // card's text column instead of lining them up as flex items.
    mount("ask-layout", [MULTI_BLOCK_QUESTION]);
    await until(() => options().length > 0, "layout flow mounts");
    const paragraphs = [
      ...host.querySelectorAll<HTMLElement>(
        ".asktool-question .asktool-rich-paragraph",
      ),
    ];
    assert(
      paragraphs.length === 2,
      `the multi-block question renders one paragraph per block, saw ${paragraphs.length}`,
    );
    const cardWidth = element(".asktool-card").getBoundingClientRect().width;
    const boxes = paragraphs.map((node) => node.getBoundingClientRect());
    assert(
      boxes[1]!.top >= boxes[0]!.bottom - 1,
      `question blocks stack vertically (tops ${boxes[0]!.top}, ${boxes[1]!.top})`,
    );
    assert(
      Math.abs(boxes[1]!.left - boxes[0]!.left) < 1,
      `question blocks share a left edge (${boxes[0]!.left}, ${boxes[1]!.left})`,
    );
    assert(
      boxes[0]!.width > cardWidth / 2,
      `a question block spans the text column (${boxes[0]!.width} of ${cardWidth})`,
    );
    const numberBox = element(
      ".asktool-question-number",
    ).getBoundingClientRect();
    assert(
      numberBox.right <= boxes[0]!.left + 1,
      `the question number sits left of the text column (${numberBox.right}, ${boxes[0]!.left})`,
    );
    assert(
      numberBox.top >= boxes[0]!.top - 1 &&
        numberBox.bottom <= boxes[0]!.top + 26,
      `the question number shares the first line with the question text (${numberBox.top}, ${boxes[0]!.top})`,
    );

    // Flow F: a long prompt scrolls inside the card, keeps header actions in
    // view, and resets to the top when Next replaces the current question.
    mount("ask-overflow", LONG_QUESTIONS);
    await until(() => {
      const body = host.querySelector<HTMLElement>(".asktool-question-body");
      return Boolean(body && body.clientHeight > 0 && body.scrollHeight > body.clientHeight);
    }, "long question has an internal scroll range");
    const firstBody = element<HTMLElement>(".asktool-question-body");
    assert(firstBody.tabIndex === 0, "the question scroller is keyboard reachable");
    const tabOrder = [
      ...host.querySelectorAll<HTMLElement>("button, input, [tabindex='0']"),
    ];
    const bodyTabIndex = tabOrder.indexOf(firstBody);
    assert(
      tabOrder.indexOf(headerButtons().primary) < bodyTabIndex &&
        bodyTabIndex < tabOrder.indexOf(options()[0]!),
      "Tab reaches the question scroller between header actions and answers",
    );
    assert(
      getComputedStyle(firstBody).overflowY === "auto",
      "the long question scrolls inside its own body",
    );
    const actionRects = Object.values(headerButtons()).map((button) => {
      const rect = button.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    assert(
      actionRects.every(({ top, bottom }) => top >= 0 && bottom <= window.innerHeight),
      "header actions stay inside the visible window",
    );
    firstBody.scrollTop = firstBody.scrollHeight;
    await frame();
    assert(firstBody.scrollTop > 0, "the question body accepts scrolling");
    assert(
      Object.values(headerButtons()).every((button, index) => {
        const rect = button.getBoundingClientRect();
        return Math.abs(rect.top - actionRects[index]!.top) < 1 &&
          Math.abs(rect.bottom - actionRects[index]!.bottom) < 1;
      }),
      "scrolling the prompt does not move its header actions",
    );
    flushSync(() => headerButtons().primary.click());
    await until(
      () => questionText().includes("Second long question"),
      "Next advances from the scrolled prompt",
    );
    assert(
      element<HTMLElement>(".asktool-question-body").scrollTop === 0,
      "the next long question starts at the top",
    );

    // Flow G: the maximum permitted prompt remains visible and answerable.
    mount("ask-max-length", [MAX_LENGTH_QUESTION]);
    await until(() => options().length === 1, "maximum-length question mounts");
    const maxLengthQuestion = "q".repeat(MAX_ASK_TOOL_QUESTION_CHARS);
    assert(
      questionText().endsWith(maxLengthQuestion),
      "the card displays the complete 300-character question",
    );
    flushSync(() => options()[0]!.click());
    flushSync(() => headerButtons().primary.click());
    await until(() => resolutions.length === 5, "maximum-length question resolves");
    assert(
      JSON.stringify(resolutions[4]!.answers) === JSON.stringify([["continue"]]),
      "the maximum-length question remains answerable",
    );

    // The pending card above stays mounted while the history row is added, so
    // its own typography is recorded here: the history stylesheet must not reach
    // it.
    const liveType = {
      label: getComputedStyle(element(".asktool-question-number")).fontSize,
      option: getComputedStyle(element(".asktool-option-description")).fontSize,
    };

    // ── Flow H: the completed ask as the transcript history renders it ──
    // The row names the tool in the session language, states the display-only
    // description the call carried, and states the answered count against every
    // question asked; the questions and answers belong to the expanded body. The
    // persisted result is the only other input here.
    const zh = i18n.createInstance();
    await zh.init({
      lng: "zh-CN",
      resources: { "zh-CN": { translation: zhCN } },
      interpolation: { escapeValue: false },
    });
    // The copy control is the only way to prove that reviewing one question at
    // a time did not trim the clipboard payload to the visible question.
    const copiedText: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedText.push(text);
        },
      },
    });
    historyHost = document.createElement("div");
    historyHost.id = "asktool-history";
    historyHost.style.cssText =
      "position:fixed;inset:0;overflow:auto;background:#141414";
    document.body.append(historyHost);
    historyRoot = createRoot(historyHost, {
      onUncaughtError: (error) => errors.push(error),
    });
    const historyElement = <T extends HTMLElement = HTMLElement>(
      selector: string,
    ): T => {
      const found = historyHost!.querySelector<T>(selector);
      assert(found, `history row: missing ${selector}`);
      return found as T;
    };
    const mountHistory = async (
      instance: typeof i18n,
      message: ReturnType<typeof askHistoryMessage>,
    ) => {
      flushSync(() =>
        historyRoot!.render(
          <I18nextProvider i18n={instance}>
            <TranscriptDisclosureProvider>
              <ToolRow key={message.id} message={message} />
            </TranscriptDisclosureProvider>
          </I18nextProvider>,
        ),
      );
      await until(
        () =>
          Boolean(
            historyHost!.querySelector(`[data-message-id="${message.id}"]`),
          ),
        "the ask history row mounts",
      );
    };
    const historyName = () => historyElement(".tool-row-name").textContent ?? "";
    const historySummary = () =>
      historyElement(".tool-row-summary").textContent ?? "";
    const historyChips = () =>
      historyElement(".tool-row-chips").textContent ?? "";
    const historyHeader = () =>
      historyElement<HTMLButtonElement>(".tool-row-header");
    const historyProgress = () =>
      historyElement(".asktool-card-progress").textContent ?? "";
    const historyNav = () => ({
      prev: historyElement<HTMLButtonElement>(".asktool-history-nav-prev"),
      next: historyElement<HTMLButtonElement>(".asktool-history-nav-next"),
    });
    const historyQuestion = () =>
      historyElement(".tool-asktool-question-copy").textContent ?? "";
    const historyAnswers = () =>
      [
        ...historyHost!.querySelectorAll<HTMLElement>(".tool-asktool-answer-value"),
      ].map((node) => node.textContent ?? "");
    const historyOptions = () =>
      [
        ...historyHost!.querySelectorAll<HTMLElement>(".asktool-history-option"),
      ].map((node) => ({
        text: node.querySelector<HTMLElement>(".asktool-history-option-copy")?.textContent ?? "",
        selected: node.classList.contains("is-selected"),
        tint: getComputedStyle(node).backgroundColor,
        rail: getComputedStyle(node).borderInlineStartWidth,
        railColor: getComputedStyle(node).borderInlineStartColor,
      }));
    const historySnapshot = () => {
      const snapshot = {
        question: historyQuestion(),
        answers: historyAnswers(),
        progress: historyProgress(),
        options: historyOptions(),
        skipped: Boolean(historyHost!.querySelector(".tool-asktool-skipped")),
        prevDisabled: historyNav().prev.disabled,
        nextDisabled: historyNav().next.disabled,
        prevLabel: historyNav().prev.getAttribute("aria-label"),
        nextLabel: historyNav().next.getAttribute("aria-label"),
        entries: historyHost!.querySelectorAll(".tool-asktool-entry").length,
      };
      lastHistorySnapshot = snapshot;
      return snapshot;
    };
    const assertReview = (
      expected: {
        question: string;
        answers: string[];
        skipped?: boolean;
        options: Array<{ text: string; selected: boolean }>;
        prevDisabled: boolean;
        nextDisabled: boolean;
      },
      label: string,
    ) => {
      const view = historySnapshot();
      assert(view.entries === 1, `${label}: only the current question is in the DOM`);
      assert(view.question === expected.question, `${label}: question (${view.question})`);
      assert(
        view.answers.join("|") === expected.answers.join("|"),
        `${label}: answers (${view.answers.join("|")})`,
      );
      assert(view.skipped === Boolean(expected.skipped), `${label}: skipped state`);
      assert(
        view.options.length === expected.options.length &&
          view.options.every(
            (option, index) =>
              option.text === expected.options[index]!.text &&
              option.selected === expected.options[index]!.selected,
          ),
        `${label}: options (${JSON.stringify(view.options)})`,
      );
      assert(
        view.prevDisabled === expected.prevDisabled &&
          view.nextDisabled === expected.nextDisabled,
        `${label}: arrow boundaries (${view.prevDisabled}/${view.nextDisabled})`,
      );
      return view;
    };

    await mountHistory(i18n, askHistoryMessage("asktool-history-en", "asktool"));
    // Identity is the session language, never the wire name.
    assert(
      historyName() === "Questions",
      `the row is named in the session language (${historyName()})`,
    );
    assert(
      !historyElement(".tool-row")
        .getAttribute("aria-label")!
        .toLowerCase()
        .includes("asktool"),
      "the wire tool name never reaches the row's accessible label",
    );
    // The hint is the call's own display metadata: it is not the first question,
    // it is never counted, and it is the model's text rather than something the
    // row derived from the questions.
    assert(
      historySummary() === HISTORY_DESCRIPTION,
      `the summary states the call's task (${historySummary()})`,
    );
    assert(
      !/(\+\d+)/.test(historySummary()),
      `the summary never counts the questions it did not show (${historySummary()})`,
    );
    assert(
      historyChips().includes("2/3 answered"),
      `the row states the answered count (${historyChips()})`,
    );
    assert(
      historyHeader().getAttribute("aria-expanded") === "false",
      "a completed ask starts collapsed",
    );
    assert(
      !historyHost!.querySelector(".tool-row-body") &&
        !historyHost!.querySelector(".tool-asktool-results"),
      "the collapsed row renders no answers",
    );

    // The user path: one click on the row opens its answers.
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the ask row expands",
    );
    const historyControls = historyHeader().getAttribute("aria-controls");
    assert(historyControls, "the expanded row names the body it controls");
    const historyBody = document.getElementById(historyControls!);
    assert(
      historyBody?.classList.contains("tool-row-body"),
      "aria-controls names the rendered body",
    );
    const results = historyElement(".tool-asktool-results");
    assert(
      results.getAttribute("aria-label") === "Questions and answers",
      `the answers keep their accessible heading (${results.getAttribute("aria-label")})`,
    );
    const firstView = assertReview(
      {
        question: "Which deployment target?",
        answers: [],
        options: [
          { text: "WebRuns in a browser", selected: false },
          { text: "DesktopInstalled on your computer", selected: true },
        ],
        prevDisabled: true,
        nextDisabled: false,
      },
      "first question",
    );
    assert(
      Boolean(historyElement(".tool-asktool-question-copy").querySelector("strong")),
      "the expanded question renders the Markdown in full",
    );
    assert(firstView.progress === "Question 1 of 3", `progress (${firstView.progress})`);
    assert(
      firstView.prevLabel === "Question 1 of 3" &&
        firstView.nextLabel === "Question 2 of 3",
      `arrows carry localized labels (${firstView.prevLabel} / ${firstView.nextLabel})`,
    );
    assert(
      firstView.options.every(
        (option) =>
          (option.tint !== "rgba(0, 0, 0, 0)") === option.selected &&
          option.rail === "0px",
      ),
      "the selected option carries the accent tint and no start-edge rail",
    );
    assert(
      !historyBody!.textContent!.includes('"answers"') &&
        !historyBody!.textContent!.includes('"questions"'),
      "the expanded body is never the serialized result",
    );
    assert(
      !historyBody!.textContent!.includes(HISTORY_DESCRIPTION),
      "the expanded body does not repeat the head's summary",
    );

    // Copy is independent of the visible question: it still carries the whole
    // answered call, in the format pinned by the SSR tests.
    flushSync(() => historyElement<HTMLButtonElement>(".tool-row-copy").click());
    await until(() => copiedText.length > 0, "the copy control runs");
    const expectedCopy = HISTORY_QUESTIONS.map(
      (entry, index) =>
        `${entry.question}：${(HISTORY_ANSWERS[index] ?? []).join("、")}`,
    ).join("\n---\n");
    assert(
      copiedText[0] === expectedCopy,
      `copy keeps every question and answer (${copiedText[0]})`,
    );

    // Read-only navigation: forward to the multi-select question, then to the
    // skipped last question, then back. No option or answer is reselectable.
    flushSync(() => historyNav().next.click());
    await until(
      () => historyQuestion() === "Which platforms should be supported?",
      "next reaches the second question",
    );
    const secondView = assertReview(
      {
        question: "Which platforms should be supported?",
        answers: [],
        options: [
          { text: "macOSApple desktop", selected: true },
          { text: "Windows", selected: false },
          { text: "Linux", selected: true },
        ],
        prevDisabled: false,
        nextDisabled: false,
      },
      "second question",
    );
    assert(secondView.progress === "Question 2 of 3", `progress (${secondView.progress})`);
    assert(
      secondView.options.filter((option) => option.selected).length === 2,
      "both multi-select answers stay highlighted",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyQuestion() === "Should beta updates be enabled?",
      "next reaches the last question",
    );
    const lastView = assertReview(
      {
        question: "Should beta updates be enabled?",
        answers: [],
        skipped: true,
        options: [
          { text: "Yes", selected: false },
          { text: "No", selected: false },
        ],
        prevDisabled: false,
        nextDisabled: true,
      },
      "last question",
    );
    assert(lastView.progress === "Question 3 of 3", `progress (${lastView.progress})`);
    assert(lastView.nextLabel === "Question 3 of 3", "next stops at the last question");
    flushSync(() => historyNav().prev.click());
    await until(
      () => historyQuestion() === "Which platforms should be supported?",
      "prev returns to the second question",
    );
    const backView = assertReview(
      {
        question: "Which platforms should be supported?",
        answers: [],
        options: [
          { text: "macOSApple desktop", selected: true },
          { text: "Windows", selected: false },
          { text: "Linux", selected: true },
        ],
        prevDisabled: false,
        nextDisabled: false,
      },
      "returned second question",
    );
    assert(backView.progress === "Question 2 of 3", `progress (${backView.progress})`);
    flushSync(() => historyNav().prev.click());
    await until(
      () => historyQuestion() === "Which deployment target?",
      "prev returns to the first question",
    );
    const resetView = assertReview(
      {
        question: "Which deployment target?",
        answers: [],
        options: [
          { text: "WebRuns in a browser", selected: false },
          { text: "DesktopInstalled on your computer", selected: true },
        ],
        prevDisabled: true,
        nextDisabled: false,
      },
      "returned first question",
    );
    assert(resetView.progress === "Question 1 of 3", `progress (${resetView.progress})`);
    assert(
      historyHost!.querySelectorAll(".asktool-history-options button").length === 0 &&
        historyHost!.querySelectorAll(".asktool-history-options input").length === 0,
      "reviewing an answer never exposes a way to change it",
    );
    // Runtime typography evidence: the visible question and option labels
    // read at the tool detail size from the one rule on the container; the
    // skipped state is checked below on the question that actually carries it.
    const historyResults = historyElement<HTMLElement>(".tool-asktool-results");
    const answersSize = getComputedStyle(historyResults).fontSize;
    assert(
      answersSize === "12px",
      `the Q&A history reads at the tool detail size (${answersSize})`,
    );
    for (const selector of [
      ".tool-asktool-question-number",
      ".tool-asktool-question-copy",
      ".asktool-history-option-label",
    ]) {
      const size = getComputedStyle(historyElement(selector)).fontSize;
      assert(
        size === answersSize,
        `${selector} inherits the history size (${size} vs ${answersSize})`,
      );
    }
    // The pending card above keeps its own tokens: the history rule reaches only
    // `.tool-asktool-*`, and adding the second root changed nothing in the card.
    assert(
      getComputedStyle(element(".asktool-question-number")).fontSize ===
        liveType.label &&
        getComputedStyle(element(".asktool-option-description")).fontSize ===
          liveType.option &&
        liveType.label !== answersSize,
      `the pending card keeps its own typography (label ${liveType.label}, option ${liveType.option})`,
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === "Question 2 of 3",
      "typography check reaches question 2",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === "Question 3 of 3",
      "typography check reaches the skipped question",
    );
    const skippedSize = getComputedStyle(
      historyElement(".tool-asktool-skipped"),
    ).fontSize;
    assert(
      skippedSize === answersSize,
      `the skipped state inherits the history size (${skippedSize} vs ${answersSize})`,
    );

    // The toggle is two-way: collapsing hides the answers, and expanding again
    // shows the same persisted ones.
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "false",
      "the ask row collapses",
    );
    assert(
      !historyHost!.querySelector(".tool-row-body"),
      "a collapsed ask hides its answers again",
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the ask row re-expands",
    );
    assert(
      historyHost!.querySelectorAll(".tool-asktool-entry").length === 1 &&
        historyAnswers().length === 0 &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        historyOptions()[1]!.selected &&
        historyProgress() === "Question 1 of 3",
      "re-expanding returns to the first persisted question and selection",
    );

    // The same persisted result in a zh-CN session under a namespaced tool
    // name: identity and labels follow the session language, nothing else.
    const zhIdentity = zh.t("chat.toolIdentityAskTool");
    const zhChip = zh.t("chat.toolChipAnswered", { answered: 2, total: 3 });
    const zhTitle = zh.t("askTool.historyTitle");
    const zhProgress1 = zh.t("askTool.progress", { current: 1, total: 3 });
    const zhProgress2 = zh.t("askTool.progress", { current: 2, total: 3 });
    const zhProgress3 = zh.t("askTool.progress", { current: 3, total: 3 });
    const zhSkipped = zh.t("askTool.skipped");
    assert(
      zhIdentity !== "chat.toolIdentityAskTool",
      `the zh-CN catalog defines the ask identity (${zhIdentity})`,
    );
    assert(
      zhTitle !== "askTool.historyTitle",
      `the zh-CN catalog defines the answer heading (${zhTitle})`,
    );
    await mountHistory(
      zh,
      askHistoryMessage("asktool-history-zh", "functions.asktool"),
    );
    // `useTranslation` hands a component's first render the translator it was
    // created with and swaps it in an effect once the new instance's language
    // event lands, so wait for the row to speak the session language before
    // reading the rest of its strings.
    await until(
      () => historyName() === zhIdentity,
      "the history row speaks the session language",
    );
    assert(
      historyName() === zhIdentity,
      `the namespaced ask is named in the session language (${historyName()})`,
    );
    // The hint is the model's own text, so the session language leaves it
    // alone: only the tool identity, the chip and the body are localized.
    assert(
      historySummary() === HISTORY_DESCRIPTION,
      `the namespaced ask keeps the model's summary (${historySummary()})`,
    );
    assert(
      historyChips().includes(zhChip),
      `the namespaced ask states the answered count (${historyChips()})`,
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the zh-CN ask row expands",
    );
    assert(
      historyElement(".tool-asktool-results").getAttribute("aria-label") ===
        zhTitle,
      "the zh-CN answers keep their localized heading",
    );
    await until(
      () => historyProgress() === zhProgress1,
      "zh-CN progress follows the session language",
    );
    assert(
      historyElement(".tool-asktool-results").getAttribute("aria-label") ===
        zhTitle,
      "the zh-CN answers keep their localized heading",
    );
    const zhFirst = historySnapshot();
    assert(
      zhFirst.entries === 1 &&
        zhFirst.question === "Which deployment target?" &&
        zhFirst.answers.length === 0 &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        zhFirst.options[1]!.selected &&
        !zhFirst.skipped,
      `the zh-CN review starts on the answered first question (${JSON.stringify(zhFirst)})`,
    );
    assert(
      historyNav().prev.disabled && !historyNav().next.disabled,
      "the zh-CN review starts at the first boundary",
    );
    assert(
      historyNav().prev.getAttribute("aria-label") === zhProgress1 &&
        historyNav().next.getAttribute("aria-label") === zhProgress2,
      "the zh-CN arrows name their target questions",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === zhProgress2,
      "zh-CN next reaches question 2",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === zhProgress3,
      "zh-CN next reaches the skipped question",
    );
    assert(
      historyElement(".tool-asktool-skipped").textContent === zhSkipped &&
        historyAnswers().length === 0,
      `the zh-CN skip is named (${historyElement(".tool-asktool-skipped").textContent})`,
    );
    assert(
      historyNav().next.disabled && !historyNav().prev.disabled,
      "the zh-CN review stops at the last question",
    );
    // A row recorded without the optional summary states no hint at all: it
    // never quotes the first question and never counts the rest, while the
    // answered chip and the whole Q&A body stay reachable.
    await mountHistory(
      i18n,
      askHistoryMessage("asktool-history-no-summary", "asktool", null),
    );
    assert(
      !historyHost!.querySelector(".tool-row-summary"),
      "a row without a description states no hint",
    );
    assert(
      !/(\+\d+)/.test(historyElement(".tool-row").textContent ?? ""),
      "a row without a description never counts its questions",
    );
    // The previous mount spoke zh-CN; the translator swaps in an effect, so wait
    // for the row to speak this session's language before reading the chip.
    await until(
      () => historyName() === "Questions",
      "the row without a description speaks the session language",
    );
    assert(
      historyChips().includes("2/3 answered"),
      `the chip stays without a hint (${historyChips()})`,
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the row without a description expands",
    );
    await until(
      () => historyProgress() === "Question 1 of 3",
      "the row without a description starts on question 1",
    );
    assert(
      historyHost!.querySelectorAll(".tool-asktool-entry").length === 1 &&
        historyAnswers().length === 0 &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        historyOptions()[1]!.selected &&
        !historyHost!.querySelector(".tool-asktool-skipped"),
      "the first answered question stays reachable without a hint",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === "Question 2 of 3",
      "the row without a description reaches question 2",
    );
    assert(
      historyAnswers().length === 0 &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        historyOptions().filter((option) => option.selected).length === 2,
      "the multi-select answers stay reachable without a hint",
    );
    flushSync(() => historyNav().next.click());
    await until(
      () => historyProgress() === "Question 3 of 3",
      "the row without a description reaches the skipped question",
    );
    assert(
      Boolean(historyHost!.querySelector(".tool-asktool-skipped")) &&
        historyAnswers().length === 0,
      "the skipped question stays reachable without a hint",
    );

    // A single-question result has nothing to switch to, so its review shows
    // no progress or arrows and still renders the recorded answer and option.
    await mountHistory(
      i18n,
      askHistoryMessage(
        "asktool-history-single",
        "asktool",
        HISTORY_DESCRIPTION,
        [
          {
            question: "Only one?",
            options: [{ label: "Yes", description: "Agree" }],
          },
        ],
        [["Yes"]],
      ),
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the single-question row expands",
    );
    assert(
      !historyHost!.querySelector(".tool-asktool-nav") &&
        !historyHost!.querySelector(".asktool-card-progress") &&
        historyHost!.querySelectorAll(".tool-asktool-entry").length === 1,
      "a one-question review shows no navigation",
    );
    assert(
      historyQuestion() === "Only one?" &&
        historyAnswers().length === 0 &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        historyOptions().length === 1 &&
        historyOptions()[0]!.selected &&
        historyOptions()[0]!.tint !== "rgba(0, 0, 0, 0)" &&
        historyOptions()[0]!.rail === "0px",
      "the single question keeps its selected option and no answer row",
    );

    // A recorded answer that matches no preset label is the user's own text.
    // With presets offered it joins the options list as the final selected
    // entry and the answer line above disappears, so the same long text is
    // never shown twice in one entry. Copy keeps the recorded text verbatim.
    await mountHistory(
      i18n,
      askHistoryMessage(
        "asktool-history-custom",
        "asktool",
        HISTORY_DESCRIPTION,
        [
          {
            question: "Which path?",
            options: [
              { label: "Alpha", description: "First choice" },
              { label: "Beta", description: "Second choice" },
            ],
          },
        ],
        [["My own answer"]],
      ),
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the custom-answer row expands",
    );
    const customEntry = historyElement(".tool-asktool-entry").textContent ?? "";
    assert(
      historyOptions().length === 3 &&
        historyOptions().map((option) => option.selected).join(",") ===
          "false,false,true" &&
        historyOptions()[2]!.text.includes("My own answer") &&
        historyOptions()[2]!.tint !== "rgba(0, 0, 0, 0)" &&
        historyOptions()[0]!.tint === "rgba(0, 0, 0, 0)" &&
        historyOptions()[1]!.tint === "rgba(0, 0, 0, 0)" &&
        historyOptions()[2]!.rail === "0px" &&
        !historyHost!.querySelector(".tool-asktool-answer") &&
        customEntry.split("My own answer").length - 1 === 1,
      "a custom answer joins the options list as the final selected entry",
    );
    const copiesBefore = copiedText.length;
    flushSync(() => historyElement<HTMLButtonElement>(".tool-row-copy").click());
    await until(
      () => copiedText.length > copiesBefore,
      "the custom-answer copy control runs",
    );
    assert(
      (copiedText[copiedText.length - 1] ?? "").includes("My own answer"),
      "copy keeps the recorded custom answer verbatim",
    );

    // Mixed multi-select: the chosen preset and the custom text both carry
    // the selected tint, and neither other preset is marked.
    await mountHistory(
      i18n,
      askHistoryMessage(
        "asktool-history-mixed",
        "asktool",
        HISTORY_DESCRIPTION,
        [
          {
            question: "Which platforms?",
            options: ["macOS", "Windows", "Linux"],
            multiSelect: true,
          },
        ],
        [["macOS", "My pick"]],
      ),
    );
    flushSync(() => historyHeader().click());
    await until(
      () => historyHeader().getAttribute("aria-expanded") === "true",
      "the mixed-answer row expands",
    );
    assert(
      historyOptions().length === 4 &&
        historyOptions().map((option) => option.selected).join(",") ===
          "true,false,false,true" &&
        historyOptions()[3]!.text.includes("My pick") &&
        historyOptions()[0]!.tint !== "rgba(0, 0, 0, 0)" &&
        historyOptions()[3]!.tint !== "rgba(0, 0, 0, 0)" &&
        historyOptions()[1]!.tint === "rgba(0, 0, 0, 0)" &&
        historyOptions()[2]!.tint === "rgba(0, 0, 0, 0)" &&
        historyOptions()[0]!.rail === "0px" &&
        historyAnswers().length === 0,
      "a mixed answer marks the preset and the custom entry selected",
    );

    const navigationEvidence = [
      firstView,
      secondView,
      lastView,
      backView,
      resetView,
    ].map((view, step) => ({
      step: step + 1,
      question: view.question,
      progress: view.progress,
      answers: view.answers,
      selected: view.options
        .filter((option) => option.selected)
        .map((option) => option.text),
      skipped: view.skipped,
      entries: view.entries,
      prevDisabled: view.prevDisabled,
      nextDisabled: view.nextDisabled,
      prevLabel: view.prevLabel,
      nextLabel: view.nextLabel,
    }));
    assert(errors.length === 0, `render errors: ${errors.map(String)}`);
    return {
      ok: true,
      resolutions: resolutions.length,
      history: {
        collapsedAndExpandedRows: 6,
        locales: ["en", "zh-CN"],
        questions: 3,
        answers: 2,
        skipped: 1,
        navigation: navigationEvidence,
        copyQuestions: copiedText[0]?.split("\n---\n").length ?? 0,
        localizedProgress: [zhProgress1, zhProgress2, zhProgress3],
        singleQuestionHasNavigation: Boolean(
          historyHost!.querySelector(".tool-asktool-nav"),
        ),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      history: lastHistorySnapshot,
    };
  } finally {
    if (historyRoot !== null) {
      const mounted = historyRoot;
      flushSync(() => mounted.unmount());
    }
    historyHost?.remove();
    flushSync(() => root.unmount());
    if (clipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    api.resolveAskTool = originalResolve;
    useAppStore.setState({
      pendingAsks: initial.pendingAsks,
      activeSessionId: initial.activeSessionId,
    });
  }
}

globalThis.asktoolCardProbe = asktoolCardProbe;
