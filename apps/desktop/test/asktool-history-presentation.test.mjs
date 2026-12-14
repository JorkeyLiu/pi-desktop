import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

const questions = [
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
  {
    question: "Should beta updates be enabled?",
    options: ["Yes", "No"],
  },
];

const message = {
  id: "asktool-history-1",
  role: "tool",
  content: "",
  createdAt: "2026-10-09T00:00:00.000Z",
  status: "complete",
  toolName: "asktool",
  toolCallId: "asktool-call-1",
  toolStatus: "success",
  toolArgs: { description: "Choose the deployment target", questions },
  toolResult: {
    content: [
      {
        type: "text",
        text: [
          "Which **deployment** target?：Desktop",
          "Which platforms should be supported?：macOS、Linux",
          "Should beta updates be enabled?：",
        ].join("\n---\n"),
      },
    ],
    details: { questions, answers: [["Desktop"], ["macOS", "Linux"], null] },
  },
};

function historyOptionRows(listHtml) {
  return [...listHtml.matchAll(/<li class="asktool-history-option( is-selected)?">([\s\S]*?)<\/li>/g)].map(
    (match) => ({ selected: Boolean(match[1]), text: match[2].replace(/<[^>]*>/g, "") }),
  );
}

test("completed asktool transcript rows show a readable Q&A summary", async (t) => {
  const ssr = await slotSsr(t, {
    translationOverrides: {
      askTool: {
        historyTitle: "Questions and answers",
        answerLabel: "Answer",
        skipped: "Skipped",
      },
    },
  });
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");

  const row = ssr.render(createElement(ToolRow, { message }));
  // The collapsed row names the tool in the session language, states the short
  // description the model wrote for the call, and states the progress against
  // every question asked: the skipped third question stays in the total, so the
  // count reads 2/3 rather than 2/2. The questions belong to the card, so the
  // row never quotes one and never counts the ones it did not show.
  assert.match(row, /tool-row-name[^>]*>Questions</);
  assert.match(row, /tool-row-summary[^>]*>Choose the deployment target</);
  assert.doesNotMatch(row, /Which deployment target\?/);
  assert.doesNotMatch(row, /\(\+\d+\)/);
  assert.doesNotMatch(row, /Asktool/);
  assert.match(row, /2\/3 answered/);
  assert.match(row, /tool-row-chips/);
  assert.doesNotMatch(row, /questions|options/);

  const blocks = buildToolPresentation(message, { hideSummaryArg: true });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "asktool");
  assert.deepEqual(blocks[0].questions[1].answers, ["macOS", "Linux"]);
  assert.equal(blocks[0].questions[2].answers, null);
  const details = ssr.render(createElement(ToolDetailBlocks, { blocks }));
  assert.match(details, /tool-asktool-results/);
  assert.match(details, /Questions and answers/);
  assert.match(details, /Which <strong>deployment<\/strong> target\?/);
  // Read-only review is one question at a time, like the pending card: the
  // other questions are reachable only through the arrows, not stacked below.
  assert.equal((details.match(/class="tool-asktool-entry"/g) ?? []).length, 1);
  assert.doesNotMatch(details, /Which platforms should be supported\?/);
  assert.doesNotMatch(details, /Should beta updates be enabled\?/);
  assert.match(details, /Question 1 of 3/);
  // A question rendered from its options states the choice in the list
  // itself: no separate left/right answer row repeats it.
  assert.equal((details.match(/class="tool-asktool-answer-value"/g) ?? []).length, 0);
  assert.doesNotMatch(details, /class="tool-asktool-answer"/);
  assert.equal((details.match(/Desktop/g) ?? []).length, 1);
  assert.doesNotMatch(details, /Skipped/);
  assert.match(details, /asktool-history-nav/);
  assert.match(details, /class="asktool-history-nav-prev[^"]*"[^>]*disabled=""/);
  assert.doesNotMatch(details, /class="asktool-history-nav-next[^"]*"[^>]*disabled=""/);
  assert.doesNotMatch(details, /"answers"|"questions"|<pre/);
  // The head already said the summary, so the body never repeats it.
  assert.doesNotMatch(details, /Choose the deployment target/);

  // The current question keeps every original choice, not just the answer
  // text. Rich labels and descriptions stay static, and only the chosen row
  // carries the selected tint. Later questions are covered in the E2E path.
  const lists = [
    ...details.matchAll(/<ul class="asktool-history-options">([\s\S]*?)<\/ul>/g),
  ].map((match) => match[1]);
  assert.equal(lists.length, 1);
  const deployment = historyOptionRows(lists[0]);
  assert.deepEqual(
    deployment.map(({ selected }) => selected),
    [false, true],
  );
  assert.match(deployment[0].text, /Web/);
  assert.match(deployment[0].text, /Runs in a browser/);
  assert.match(deployment[1].text, /Desktop/);
  assert.match(deployment[1].text, /Installed on your computer/);
  // Selection reads from the accent tint and the primary label colour
  // only: no left rail, no check-mark element and no checkbox column.
  assert.doesNotMatch(details, /asktool-history-option-mark|✓/);
  for (const list of lists) {
    assert.doesNotMatch(list, /<button|role="radio"|role="checkbox"|class="asktool-option"/);
  }
});

test("a namespaced asktool call keeps its identity, summary and progress", async (t) => {
  const ssr = await slotSsr(t);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");

  const namespaced = { ...message, toolName: "functions.asktool" };
  const row = ssr.render(createElement(ToolRow, { message: namespaced }));
  assert.match(row, /tool-row-name[^>]*>Questions</);
  assert.match(row, /tool-row-summary[^>]*>Choose the deployment target</);
  assert.match(row, /2\/3 answered/);
  const blocks = buildToolPresentation(namespaced);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "asktool");
});

test("asktool rows retain generic output when structured history is unavailable", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const legacy = buildToolPresentation({
    ...message,
    toolResult: "Which deployment target?：Desktop",
  });
  assert.ok(legacy.some((block) => block.kind === "code" && block.role === "output"));
  assert.ok(legacy.some((block) => block.role === "input"));

  const malformed = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "invalid" }],
      details: { questions: "invalid", answers: [] },
    },
  });
  assert.ok(malformed.length > 0);
  assert.notEqual(malformed[0].kind, "asktool");
});

test("an asktool row without a description keeps its name, chip and answers", async (t) => {
  const ssr = await slotSsr(t);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");

  // A call recorded before the optional summary existed, or one whose model left
  // it out: the row states no hint at all rather than quoting the first question
  // or counting the rest.
  const withoutSummary = { ...message, toolArgs: { questions } };
  const row = ssr.render(createElement(ToolRow, { message: withoutSummary }));
  assert.match(row, /tool-row-name[^>]*>Questions</);
  assert.doesNotMatch(row, /tool-row-summary/);
  assert.doesNotMatch(row, /\(\+\d+\)/);
  assert.match(row, /2\/3 answered/);

  // The chip and the expanded body still describe the whole call, while the
  // body itself shows only the first question until the reader moves forward.
  const blocks = buildToolPresentation(withoutSummary, { hideSummaryArg: true });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "asktool");
  assert.deepEqual(
    blocks[0].questions.map((entry) => entry.answers),
    [["Desktop"], ["macOS", "Linux"], null],
  );
  const details = ssr.render(createElement(ToolDetailBlocks, { blocks }));
  assert.match(details, /Which <strong>deployment<\/strong> target\?/);
  assert.doesNotMatch(details, /Which platforms should be supported\?/);
  assert.doesNotMatch(details, /Should beta updates be enabled\?/);
});

test("answered asktool history tolerates custom answers and missing options", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");

  // A custom answer matches no preset: it joins the options list as the
  // final entry, selected like a chosen preset, and the answer line is
  // omitted so the text appears exactly once. Malformed options from a
  // truncated preview are dropped instead of rendering as empty rows.
  const custom = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "Pick one：My own answer" }],
      details: {
        questions: [
          {
            question: "Pick one",
            options: [
              { label: "Alpha", description: "First choice" },
              "Beta",
              7,
              { label: "   " },
            ],
          },
        ],
        answers: [["My own answer"]],
      },
    },
  });
  assert.deepEqual(custom[0].questions[0].options, [
    { label: "Alpha", description: "First choice" },
    "Beta",
  ]);
  const customHtml = ssr.render(createElement(ToolDetailBlocks, { blocks: custom }));
  const customList = customHtml.match(/<ul class="asktool-history-options">([\s\S]*?)<\/ul>/)[1];
  const customRows = historyOptionRows(customList);
  assert.deepEqual(
    customRows.map(({ selected }) => selected),
    [false, false, true],
  );
  assert.match(customRows[2].text, /My own answer/);
  assert.match(customList, /First choice/);
  assert.doesNotMatch(customHtml, /✓|asktool-history-option-mark/);
  assert.equal((customHtml.match(/tool-asktool-answer-value/g) ?? []).length, 0);
  assert.equal((customHtml.match(/My own answer/g) ?? []).length, 1);

  // Mixed multi-select: the chosen preset and the custom entry both carry
  // the selected tint, every other preset stays unselected, and the answer
  // line is still omitted rather than repeating half of it.
  const mixed = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "Pick many：macOS、My pick" }],
      details: {
        questions: [
          {
            question: "Pick many",
            options: ["macOS", "Windows", "Linux"],
            multiSelect: true,
          },
        ],
        answers: [["macOS", "My pick"]],
      },
    },
  });
  const mixedHtml = ssr.render(createElement(ToolDetailBlocks, { blocks: mixed }));
  const mixedList = mixedHtml.match(/<ul class="asktool-history-options">([\s\S]*?)<\/ul>/)[1];
  const mixedRows = historyOptionRows(mixedList);
  assert.deepEqual(
    mixedRows.map(({ selected }) => selected),
    [true, false, false, true],
  );
  assert.match(mixedRows[3].text, /My pick/);
  assert.equal((mixedHtml.match(/tool-asktool-answer-value/g) ?? []).length, 0);
  assert.equal((mixedHtml.match(/My pick/g) ?? []).length, 1);

  // Sessions recorded before options existed still get their Q&A summary and
  // no empty options list.
  const legacy = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "Old question：Legacy" }],
      details: { questions: [{ question: "Old question" }], answers: [["Legacy"]] },
    },
  });
  assert.equal("options" in legacy[0].questions[0], false);
  const legacyHtml = ssr.render(createElement(ToolDetailBlocks, { blocks: legacy }));
  assert.doesNotMatch(legacyHtml, /asktool-history-options|tool-asktool-options/);
  assert.match(legacyHtml, /Old question/);
  assert.match(legacyHtml, /Legacy/);

  const invalidOnly = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "Invalid：Answer" }],
      details: {
        questions: [{ question: "Invalid", options: [42, null, { label: "  " }] }],
        answers: [["Answer"]],
      },
    },
  });
  assert.equal("options" in invalidOnly[0].questions[0], false);
});

test("a one-question history needs no arrows and an empty history keeps its fallback", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");

  const single = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "Only question：Yes" }],
      details: { questions: [{ question: "Only question" }], answers: [["Yes"]] },
    },
  });
  const singleHtml = ssr.render(createElement(ToolDetailBlocks, { blocks: single }));
  assert.match(singleHtml, /Only question/);
  assert.doesNotMatch(singleHtml, /tool-asktool-nav|asktool-history-nav/);
  assert.equal((singleHtml.match(/class="tool-asktool-entry"/g) ?? []).length, 1);

  const empty = buildToolPresentation({
    ...message,
    toolResult: {
      content: [{ type: "text", text: "nothing recorded" }],
      details: { questions: [], answers: [] },
    },
  });
  assert.equal(empty.some((block) => block.kind === "asktool"), false);
  const emptyHtml = ssr.render(createElement(ToolDetailBlocks, { blocks: empty }));
  assert.match(emptyHtml, /tool-raw/);
  assert.doesNotMatch(emptyHtml, /tool-asktool-results/);
});
