import {
  readStoreModuleSync,
  readTranscriptSourceSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("session fork is wired through protocol, main, API, store, and sidebar", () => {
  const protocol = read("../../../packages/shared/src/protocol.ts");
  const main = readMainSourceSync();
  const api = read("../src/lib/api.ts");
  const store = [
    readStoreModuleSync("slices/session-slice.ts"),
    readStoreModuleSync("runtime/session-coordination.ts"),
  ].join("\n");
  const sidebar = read("../src/components/Sidebar.tsx");

  assert.match(
    protocol,
    /sessionFork:\s*"pi-desktop\/session\/fork"/,
  );
  assert.match(protocol, /PROTOCOL_VERSION = 11/);
  assert.match(main, /handle\(\s*IPC\.invoke\.sessionFork,/);
  assert.match(main, /activeTurns\.has\(sessionId\)/);
  assert.match(main, /"session\.fork"/);
  // The renderer's newest-page bound reaches the host, and a bad bound is
  // rejected before the child is committed.
  assert.match(main, /forkResponseBound\(input\.messageLimit, "messageLimit"\)/);
  assert.match(main, /forkResponseBound\(input\.contentLimit, "contentLimit"\)/);
  assert.match(main, /\{ messageLimit \}/);
  assert.match(main, /\{ contentLimit \}/);
  assert.match(
    api,
    /forkSession:\s*\(sessionId: string, title\?: string, throughMessageId\?: string\)/,
  );
  // The desktop asks for the newest page; the answer's window fields decide the
  // renderer window, so a bounded fork is not mistaken for the whole transcript.
  assert.match(api, /...FORK_INITIAL_WINDOW/);
  assert.match(store, /forkSession:\s*\(id\)\s*=>/);
  assert.match(store, /commitForkedSession\(result\.session/);
  assert.match(sidebar, /data-action="fork-session"/);
  assert.match(sidebar, /disabled=\{Boolean\(runningSessions\[session\.id\]\)\}/);
  assert.match(sidebar, /<IconBranch size=\{14\} \/>/);
  assert.match(sidebar, /\[role="menuitem"\]:not\(:disabled\)/);
});

test("assistant response fork reuses isolated session snapshots", () => {
  const main = readMainSourceSync();
  const store = [
    readStoreModuleSync("slices/session-slice.ts"),
    readStoreModuleSync("runtime/session-coordination.ts"),
  ].join("\n");
  const transcript = readTranscriptSourceSync();

  assert.match(main, /throughMessageId/);
  assert.match(store, /forkAssistantMessage:\s*\(messageId, sourceSessionId\)\s*=>/);
  assert.match(store, /api\.forkSession\([\s\S]*?messageId/);
  assert.match(transcript, /forkAssistantMessage\(actionMessage\.id, paneSessionId \|\| undefined\)/);
  assert.match(transcript, /chat\.forkResponse/);
});

test("session fork labels are localized", () => {
  const english = read("../../../packages/i18n/src/locales/en/index.ts");
  const chinese = read("../../../packages/i18n/src/locales/zh-CN/index.ts");

  assert.match(english, /createBranch:\s*"Branch from here"/);
  assert.match(english, /branchTitle:\s*"\{\{title\}\} \(branch\)"/);
  assert.match(chinese, /createBranch:\s*"从此处分支"/);
  assert.match(chinese, /branchTitle:\s*"\{\{title\}\}（分支）"/);
});

test("a fork is recorded even when a newer navigation took over (D-fork-msg-loss)", async () => {
  const { FORK_INITIAL_WINDOW, FORKED_SESSION_WINDOW, commitForkedSessionState, forkedSessionMessages, forkedSessionWindow } =
    await import("../src/lib/session-fork.ts");
  const { TRANSCRIPT_CONTENT_LIMIT, TRANSCRIPT_PAGE_SIZE } = await import(
    "../src/lib/transcript-reading.ts"
  );

  const current = {
    sessions: [{ id: "source" }],
    navStack: [{ page: "chat", sessionId: "source" }],
    navIndex: 0,
  };

  // The host already committed the child, so it must reach the sidebar whether
  // or not this fork still owns the view.
  const stale = commitForkedSessionState(current, { id: "child" }, { activate: false });
  assert.deepEqual(
    stale.sessions.map((session) => session.id),
    ["child", "source"],
    "a superseded fork must still list the child session",
  );
  assert.equal(stale.activated, false);
  assert.equal(stale.navStack, current.navStack, "a superseded fork records no history entry");
  assert.equal(stale.navIndex, current.navIndex);

  const active = commitForkedSessionState(current, { id: "child" }, { activate: true });
  assert.deepEqual(active.sessions.map((session) => session.id), ["child", "source"]);
  assert.equal(active.activated, true);
  assert.deepEqual(active.navStack.at(-1), { page: "chat", sessionId: "child" });
  assert.equal(active.navIndex, active.navStack.length - 1);

  // Re-forking the same id replaces the row instead of duplicating it.
  const again = commitForkedSessionState(
    { ...current, sessions: [{ id: "child" }, { id: "source" }] },
    { id: "child", title: "renamed" },
    { activate: true },
  );
  assert.equal(again.sessions.filter((session) => session.id === "child").length, 1);
  assert.equal(again.sessions[0].title, "renamed");

  // The fork request mirrors the ordinary transcript page, and a legacy answer
  // with no bounds stays the closed whole-transcript window.
  assert.deepEqual(FORK_INITIAL_WINDOW, {
    messageLimit: TRANSCRIPT_PAGE_SIZE,
    contentLimit: TRANSCRIPT_CONTENT_LIMIT,
  });
  assert.deepEqual(FORKED_SESSION_WINDOW, { messageStart: 0, hasMoreBefore: false });
  assert.deepEqual(forkedSessionWindow({}), { messageStart: 0, hasMoreBefore: false });
  // A bounded response names the page it carried and stays pageable.
  assert.deepEqual(
    forkedSessionWindow({ messageStart: 3900, hasMoreBefore: true }, FORK_INITIAL_WINDOW),
    { messageStart: 3900, hasMoreBefore: true, contentLimited: true },
  );
  // A short child needs no paging, but the content cap still made its fields
  // display-only: that window is not canonical action input either.
  assert.deepEqual(
    forkedSessionWindow({}, FORK_INITIAL_WINDOW),
    { messageStart: 0, hasMoreBefore: false, contentLimited: true },
  );
  assert.deepEqual(forkedSessionMessages({ id: "child" }), []);
  assert.deepEqual(
    forkedSessionMessages({ id: "child", messages: [{ id: "m1" }] }).map((m) => m.id),
    ["m1"],
  );
});

test("fork actions commit the child through one durable helper", () => {
  const sessionSlice = readStoreModuleSync("slices/session-slice.ts");
  const coordination = readStoreModuleSync("runtime/session-coordination.ts");

  // Both entry points must route through the helper that records the child
  // unconditionally and only makes activation depend on the navigation intent.
  // Both entry points join one in-flight guard and delegate to these two bodies,
  // so the bodies are what must keep the child and the activation rule together.
  assert.match(sessionSlice, /forkSession:\s*\(id\)\s*=>[\s\S]*?forkOnce\(/);
  assert.match(sessionSlice, /forkAssistantMessage:\s*\(messageId, sourceSessionId\)\s*=>[\s\S]*?forkOnce\(/);
  const forkSessionBlock = sessionSlice.slice(
    sessionSlice.indexOf("async function runSessionFork"),
    sessionSlice.indexOf("async function runMessageFork"),
  );
  assert.match(
    forkSessionBlock,
    /commitForkedSession\(result\.session,\s*\{\s*activate: runtime\.navigationIntentIsCurrent\(intent\)/,
    "forkSession must record the child and gate only activation",
  );
  const forkAssistantBlock = sessionSlice.slice(
    sessionSlice.indexOf("async function runMessageFork"),
    sessionSlice.indexOf("return {", sessionSlice.indexOf("async function runMessageFork")),
  );
  assert.match(
    forkAssistantBlock,
    /commitForkedSession\(result\.session,\s*\{\s*activate: runtime\.navigationIntentIsCurrent\(intent\)/,
    "forkAssistantMessage must record the child and gate only activation",
  );
  // A bare early return on a stale intent is what dropped the branch before.
  assert.doesNotMatch(
    forkSessionBlock,
    /if \(!navigationIntentIsCurrent\(intent\)\) return;\s*const \{ messages/,
  );

  // The helper caches the transcript so re-selection paints from memory.
  const helper = coordination.slice(
    coordination.indexOf("function commitForkedSession"),
    coordination.indexOf("function revealEmptyCreatingSession"),
  );
  assert.match(helper, /cacheSessionTranscript\(summary\.id,\s*messages,\s*historyWindow\)/);
  assert.match(helper, /rememberSessionCompactions\(summary\.id,\s*session\)/);
});
