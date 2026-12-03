/**
 * Transcript rows read one session capability each. Resolving that session
 * through the published list on every store commit is a whole-list scan per
 * row; the index resolves it by array identity, and the rows subscribe to the
 * capability rather than to the row object.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { sessionSummaryById } = await import("../src/lib/session-index.ts");

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const session = (id, overrides = {}) => ({
  id,
  title: id,
  messageCount: 1,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  ...overrides,
});

test("the index resolves a row by id without rescanning the list", () => {
  const sessions = [session("a"), session("b"), session("c")];
  assert.equal(sessionSummaryById(sessions, "b"), sessions[1]);
  assert.equal(sessionSummaryById(sessions, "missing"), undefined);
  assert.equal(sessionSummaryById(sessions, undefined), undefined);
  // A repeated lookup on the same published array answers from the index.
  const first = sessionSummaryById(sessions, "c");
  assert.equal(sessionSummaryById(sessions, "c"), first);
});

test("the first published row wins, exactly like a list scan", () => {
  const duplicate = session("a", { title: "newer" });
  const sessions = [session("a"), duplicate];
  assert.equal(sessionSummaryById(sessions, "a"), sessions[0]);
});

test("a new published array gets its own index", () => {
  const first = [session("a"), session("b")];
  const second = [session("a", { capabilities: { canPrompt: true, canStop: true, canEditMessages: false } }), session("b")];
  assert.equal(sessionSummaryById(first, "a"), first[0]);
  assert.equal(sessionSummaryById(second, "a"), second[0]);
  assert.equal(sessionSummaryById(second, "a").capabilities.canEditMessages, false);
});

test("rows subscribe to the capability they read, not to the session list", async () => {
  const [messageRow, assistantTurn] = await Promise.all([
    read("../src/features/chat/transcript/MessageRow.tsx"),
    read("../src/features/chat/transcript/AssistantTurn.tsx"),
  ]);

  for (const source of [messageRow, assistantTurn]) {
    assert.match(source, /"\.\.\/\.\.\/\.\.\/lib\/session-index"/);
    assert.match(source, /sessionSummaryById\(s\.sessions, paneSessionId\)/);
    assert.doesNotMatch(
      source,
      /s\.sessions\.find\(\(item\) => item\.id === paneSessionId\)/,
      "a transcript row must not scan the list per store commit",
    );
  }

  // The capability itself is the subscribed value: an unchanged list
  // publication cannot re-render these rows.
  const booleanSelector = (name) =>
    new RegExp(`const ${name} = useAppStore\\(\\(s\\) =>\\s*sessionAllows\\(`);
  for (const name of ["canEditMessages", "canAttach", "canUseLocalTools"]) {
    assert.match(messageRow, booleanSelector(name));
  }
  assert.match(assistantTurn, booleanSelector("canEditMessages"));
});
