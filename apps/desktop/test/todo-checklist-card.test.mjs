import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

/*
 * The checklist card a `TodoWrite` row renders.
 *
 * The host counts a cancelled item as neither completed nor outstanding, so the
 * progress ratio has no denominator left when every item was dropped. Printing
 * "0/0" (and an equally meaningless progress bar) claimed the work had made no
 * progress and gave assistive technology an invalid range. Each state now
 * speaks for itself: an empty checklist says it was cleared, an all-cancelled
 * one says so, and a mixed one keeps its ratio and names the cancellations.
 */

const message = (details, args) => ({
  id: "todo-1",
  role: "tool",
  content: "",
  createdAt: "2026-10-20T00:00:00.000Z",
  status: "complete",
  toolName: "TodoWrite",
  toolCallId: "call-todo-1",
  toolStatus: "success",
  toolArgs: args,
  toolResult: { content: [{ type: "text", text: details.text }], details },
});

test("a mixed checklist keeps its ratio and names the cancelled items", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");
  const blocks = buildToolPresentation(
    message(
      {
        text: "Checklist updated: 1/2 completed, 1 cancelled",
        revision: 6,
        summary: { completed: 1, total: 2, inProgress: 0, cancelled: 1 },
        warnings: [],
        todos: [
          { content: "Verified item", status: "completed", priority: "medium" },
          { content: "Dropped item", status: "cancelled", priority: "medium" },
          { content: "Still open", status: "pending", priority: "medium" },
        ],
      },
      {
        todos: [
          { content: "Verified item", status: "completed", priority: "medium" },
          { content: "Dropped item", status: "cancelled", priority: "medium" },
          { content: "Still open", status: "pending", priority: "medium" },
        ],
      },
    ),
  );

  const html = ssr.render(createElement(ToolDetailBlocks, { blocks }));
  // The cumulative ratio excludes the cancelled item, and the count is named
  // beside it instead of silently disappearing.
  assert.match(html, /1\/2 completed/);
  assert.match(html, /1 cancelled/);
  assert.match(html, /role="progressbar"/);
  assert.match(html, /aria-valuemax="2"/);
  assert.match(html, /aria-valuenow="1"/);
  // Three rows: the cancelled one is still listed, not swallowed by the ratio.
  assert.equal(html.match(/class="tool-todo-row/g)?.length, 3);
});

test("an all-cancelled checklist states it instead of showing 0/0", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");
  const blocks = buildToolPresentation(
    message(
      {
        text: "Checklist updated: 0/0 completed, 2 cancelled",
        revision: 7,
        summary: { completed: 0, total: 0, inProgress: 0, cancelled: 2 },
        warnings: [],
        todos: [
          { content: "First dropped item", status: "cancelled", priority: "medium" },
          { content: "Second dropped item", status: "cancelled", priority: "medium" },
        ],
      },
      {
        todos: [
          { content: "First dropped item", status: "cancelled", priority: "medium" },
          { content: "Second dropped item", status: "cancelled", priority: "medium" },
        ],
      },
    ),
  );

  const html = ssr.render(createElement(ToolDetailBlocks, { blocks }));
  assert.match(html, /All 2 items cancelled/);
  // A ratio over an empty denominator is not progress: no bar is offered.
  assert.doesNotMatch(html, /role="progressbar"/);
  assert.doesNotMatch(html, /0\/0/);
  assert.doesNotMatch(html, /aria-valuemax="0"/);
  // The rows themselves stay readable.
  assert.match(html, /First dropped item/);
  assert.match(html, /Second dropped item/);
});

test("an empty checklist says it holds nothing and offers no progress", async (t) => {
  const ssr = await slotSsr(t);
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const { ToolDetailBlocks } = await ssr.load("/src/components/ToolDetails.tsx");
  const blocks = buildToolPresentation(
    message(
      {
        text: "Checklist updated: 0/0 completed",
        revision: 8,
        summary: { completed: 0, total: 0, inProgress: 0, cancelled: 0 },
        warnings: [],
        todos: [],
      },
      { todos: [] },
    ),
  );

  const html = ssr.render(createElement(ToolDetailBlocks, { blocks }));
  assert.match(html, /Checklist cleared/);
  assert.doesNotMatch(html, /role="progressbar"/);
  assert.doesNotMatch(html, /tool-todo-row/);
});

test("a cleared checklist row still has a body for its disclosure", async (t) => {
  const ssr = await slotSsr(t);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const html = ssr.render(
    createElement(ToolRow, {
      message: message(
        {
          text: "Checklist updated: 0/0 completed",
          revision: 9,
          summary: { completed: 0, total: 0, inProgress: 0, cancelled: 0 },
          warnings: [],
          todos: [],
        },
        { todos: [] },
      ),
    }),
  );

  const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls, "the open checklist row names the body it controls");
  assert.match(html, new RegExp(`id="${controls}"`));
  assert.match(html, /Checklist cleared/);
});

/*
 * The expanded row's body is the checklist itself. The card states its own
 * progress and its own items, so the generic block frame above it could only
 * render an empty header row holding a copy control over the whole list: the
 * row keeps its disclosure, and the body starts at the progress line.
 */
test("an expanded checklist row renders the checklist without a frame header", async (t) => {
  const ssr = await slotSsr(t);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const todos = [
    { content: "Read the row", status: "completed", priority: "medium" },
    { content: "Unify the card", status: "in_progress", priority: "high" },
  ];
  const html = ssr.render(
    createElement(ToolRow, {
      message: message(
        {
          text: "Checklist updated: 1/2 completed; current: Unify the card",
          revision: 10,
          summary: { completed: 1, total: 2, inProgress: 1, cancelled: 0 },
          warnings: [],
          todos,
        },
        { todos },
      ),
    }),
  );

  // The row is the one payload that opens itself, and its disclosure still
  // names the body it renders.
  assert.match(html, /aria-expanded="true"/);
  const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls, "the open checklist row names the body it controls");
  assert.match(html, new RegExp(`id="${controls}"`));
  // That body is the checklist: no generic section head, no copy-only header
  // row, and no leftover label above the progress line.
  assert.doesNotMatch(html, /tool-row-section-head/);
  assert.doesNotMatch(html, /tool-row-copy/);
  assert.doesNotMatch(html, />Checklist</);
  assert.match(html, /class="tool-todo"/);
  assert.match(html, /1\/2 completed/);
  assert.equal(html.match(/class="tool-todo-row/g)?.length, 2);
  // Each row still carries its state glyph and its priority.
  assert.match(html, /tool-todo-symbol/);
  assert.match(html, /tool-todo-priority/);
});

/*
 * A failed TodoWrite validation starts collapsed: the long validation error
 * stays one click away instead of dumping on the reader, while the header
 * keeps its enabled disclosure. A successful write keeps opening itself, and
 * running rows keep the live checklist open through the same default.
 */
test("a failed TodoWrite validation starts collapsed with an enabled disclosure", async (t) => {
  const ssr = await slotSsr(t);
  const { ToolRow } = await ssr.load("/src/features/chat/transcript/ToolRow.tsx");
  const todos = [
    { content: "Read the row", status: "in_progress", priority: "medium" },
  ];
  const failed = {
    id: "todo-failed",
    role: "tool",
    content: "",
    createdAt: "2026-10-20T00:00:00.000Z",
    status: "complete",
    toolName: "TodoWrite",
    toolCallId: "call-todo-failed",
    toolStatus: "error",
    isError: true,
    toolArgs: { todos },
    toolResult: {
      content: [
        {
          type: "text",
          text: "TodoWrite validation failed: todos[0].status must be one of pending, in_progress, completed, cancelled",
        },
      ],
      details: {
        error:
          "TodoWrite validation failed: todos[0].status must be one of pending, in_progress, completed, cancelled",
      },
      isError: true,
    },
  };
  const collapsed = ssr.render(createElement(ToolRow, { message: failed }));
  const head = collapsed.match(/<button class="tool-row-header"[^>]*>/)?.[0];
  assert.ok(head, "the failed checklist row renders its header toggle");
  assert.ok(head.includes('aria-expanded="false"'), "the failed row starts collapsed");
  assert.ok(!head.includes("disabled"), "the collapsed row keeps an enabled toggle");
  assert.ok(head.includes("aria-controls="), "the collapsed row still names its body");
  const controls = head.match(/aria-controls="([^"]+)"/)?.[1];
  assert.ok(controls, "the collapsed failed row names the body it controls");
  assert.doesNotMatch(collapsed, /tool-row-body/, "no failed body is dumped on the reader");
  // The success control: the same checklist shape keeps opening itself.
  const ok = ssr.render(
    createElement(ToolRow, {
      message: message(
        {
          text: "Checklist updated: 0/1 completed; current: Read the row",
          revision: 11,
          summary: { completed: 0, total: 1, inProgress: 1, cancelled: 0 },
          warnings: [],
          todos,
        },
        { todos },
      ),
    }),
  );
  assert.match(ok, /aria-expanded="true"/, "a successful write keeps opening itself");
  // Manual expansion still reaches the reason: the presentation the disclosure
  // would open on is exactly the validation error note.
  const { buildToolPresentation } = await ssr.load("/src/lib/tool-presentation.ts");
  const blocks = buildToolPresentation(failed);
  assert.equal(blocks.length, 1, "the failed body is the error note alone");
  assert.equal(blocks[0].role, "error");
  assert.match(blocks[0].text, /TodoWrite validation failed/);
});
