#!/usr/bin/env node
/**
 * Real Electron/Chromium regression for turn visibility after an error
 * dismiss: an empty assistant fragment that only carried a model id and a
 * 502 error must not leave an isolated model capsule or a blank
 * `.message-row` behind once the error is dismissed.
 *
 * Isolation: a throwaway Electron profile in a temp directory, a hidden
 * sandboxed window, and an in-page preload stub (`window.piDesktop`) that
 * answers only `session.get` for the subagent tab. No user instance, no
 * `verify:ui:*`, no provider, no network, no installs. The fixture is
 * generated into the temp directory at run time (this runner is the only
 * file this check adds) and bundles the production components:
 * `buildTranscriptEntries` + `TranscriptEntryView` for the main session,
 * `ChatTranscript` for the waiting lane, and `SubagentTranscriptTab` for
 * the delegate pane.
 *
 * Scenarios (real DOM clicks and real CSS geometry throughout):
 *   A. Pure empty lower segment: same-turn Task/TaskWait, then a
 *      `throughPosition` rebuild mark splits the turn; the lower fragment
 *      is empty text + modelId + 502 error. After a real dismiss click the
 *      error, the isolated model capsule and the blank message row must be
 *      gone immediately (no remount), in both thinking display modes,
 *      while the rebuild divider and the upper segment stay.
 *   B. Mixed turn: the lower segment also has a content fragment. Only the
 *      empty fragment disappears; the segment, the divider and both sides'
 *      model capsules stay.
 *   C. Live turn: streaming text, active thinking, a running tool, the
 *      process disclosure (open/close/reopen by real clicks), an image
 *      attachment chip, no model capsule while active, and the
 *      waiting-model runtime lane via `ChatTranscript`.
 *   D. Delegate pane: production `SubagentTranscriptTab` paints a child
 *      empty 502 fragment; after dismiss its `MeasuredRow` wrapper must
 *      not occupy height, while the non-empty child rows (and their
 *      `data-message-id` anchors, the `unit.messageId` identity) stay.
 *      The child history is longer than the mounted slice cap, so after
 *      the dismiss the check scrolls the empty unit out of the slice,
 *      switches thinking display mode there, and scrolls back: the
 *      scroller height, spacer heights and neighbour gap must not regain
 *      the hidden unit's height from stale measurements or estimates.
 *      A runtime handoff anchored on the empty fragment is deliberately
 *      not asserted: no supported fixture path installs one, and this
 *      check does not infer that contract statically.
 *
 * Prerequisites (owned by the environment agent, never installed here):
 *   pnpm install && pnpm build:js
 * Run:
 *   node scripts/e2e-turn-visibility.mjs
 * Optional: PI_TURN_VISIBILITY_SCREENSHOT_PATH, PI_ELECTRON_BINARY.
 * On the unfixed base this is expected to FAIL in scenarios A, B and D
 * (capsule / blank bubble / measured wrapper survive the dismiss).
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));

/** Read-only provenance for the delivery record: tested source + base. */
function gitText(args) {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}
/** SHA-256 over the production sources this check bundles, so a rerun can
 * name the exact tree it exercised even while the worktree is dirty. */
function sourceFingerprint() {
  const files = [
    "apps/desktop/src/features/chat/transcript/SubagentTranscriptRows.tsx",
    "apps/desktop/src/features/chat/transcript/AssistantTurn.tsx",
    "apps/desktop/src/features/chat/transcript/AssistantTurnParts.tsx",
    "apps/desktop/src/features/chat/transcript/hooks/use-subagent-row-hydration.ts",
    "apps/desktop/src/lib/subagent-row-window.ts",
    "apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx",
  ];
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file + "\0");
    try { hash.update(readFileSync(join(root, file))); } catch { hash.update("MISSING"); }
    hash.update("\0");
  }
  return hash.digest("hex");
}
const environment = {
  testedSource: root,
  head: gitText(["rev-parse", "HEAD"]),
  branch: gitText(["rev-parse", "--abbrev-ref", "HEAD"]),
  dirty: gitText(["status", "--short"]).split("\n").filter(Boolean).length,
  sourceFingerprint: sourceFingerprint(),
  platform: process.platform + "/" + process.arch,
  node: process.version,
};
console.log("TURN_VISIBILITY_ENV " + JSON.stringify(environment));

/** Fail before Electron with the exact missing prerequisite, never install. */
function preflight() {
  const missing = [];
  const need = (path, label) => {
    if (!existsSync(join(root, path))) missing.push(label + " (" + path + ")");
  };
  need("apps/desktop/node_modules/react", "desktop dependencies");
  need("apps/desktop/out/renderer/index.html", "built renderer: run pnpm build:js");
  if (missing.length) {
    throw new Error(
      "turn-visibility environment is not ready; missing " +
        missing.join(", ") +
        ". This script never installs dependencies or builds; the environment agent owns pnpm install + pnpm build:js.",
    );
  }
}
preflight();

const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const screenshotPath =
  process.env.PI_TURN_VISIBILITY_SCREENSHOT_PATH ?? join(tmpdir(), "pi-turn-visibility.png");
const temp = await mkdtemp(join(tmpdir(), "pi-turn-visibility-"));

const FIXTURE = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { buildTranscriptEntries } from "__TV_ROOT__/apps/desktop/src/lib/assistant-turns";
import { TranscriptEntryView } from "__TV_ROOT__/apps/desktop/src/features/chat/transcript/AssistantTurn";
import { ChatTranscript } from "__TV_ROOT__/apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SubagentTranscriptTab } from "__TV_ROOT__/apps/desktop/src/components/workpanel/SubagentTranscriptTab";
import { useAppStore } from "__TV_ROOT__/apps/desktop/src/stores/app-store";

declare global {
  var turnVisibilityProbe: () => Promise<unknown>;
}

var failures: string[] = [];
var facts: Record<string, unknown> = {};
function check(ok: boolean, label: string) {
  if (!ok) failures.push(label);
  return ok;
}
const frames = (count = 3) =>
  new Promise<void>((resolve) => {
    const tick = (left: number) => {
      if (left <= 0) resolve();
      else requestAnimationFrame(() => tick(left - 1));
    };
    tick(count);
  });
async function settle(host: HTMLElement) {
  let previous = "";
  for (let attempt = 0; attempt < 40; attempt++) {
    await frames(1);
    const rows = host.querySelectorAll(".message-row");
    const signature = [
      host.scrollHeight,
      rows.length,
      rows[0]?.getBoundingClientRect().top,
      rows[rows.length - 1]?.getBoundingClientRect().bottom,
    ].join(":");
    if (signature === previous) return;
    previous = signature;
  }
}
function click(element: Element | null | undefined, label: string) {
  check(Boolean(element), label + ": clickable element is missing");
  if (!element) return;
  flushSync(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}
const heightOf = (el: Element | null | undefined) =>
  el ? el.getBoundingClientRect().height : null;
const topOf = (el: Element | null | undefined) =>
  el ? el.getBoundingClientRect().top : null;
function rowWithText(host: HTMLElement, text: string) {
  return [...host.querySelectorAll<HTMLElement>(".message-row")].find((row) =>
    (row.textContent ?? "").includes(text),
  );
}
function chipWithText(host: HTMLElement, text: string) {
  return [...host.querySelectorAll(".message-meta-chip.model")].find((chip) =>
    (chip.textContent ?? "").includes(text),
  );
}

const SESSION = "tv-main";
const CHILD_SESSION = "tv-child-session";
const TASK_CALL = "tv-task-call";
const DELEGATION = "tv-delegation";
const at = (local: number) => "2026-09-13T00:00:" + String(local).padStart(2, "0") + ".000Z";
function msg(anchor: number, local: number, id: string, role: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    role,
    content,
    createdAt: at(10 + local),
    status: "complete",
    canonicalPosition: { anchor, local },
    ...extra,
  } as never;
}
const error502 = () => ({
  code: "HTTP_502",
  message: "502 Bad Gateway: upstream model unavailable",
  retriable: true,
});
function taskTool(anchor: number, local: number, id: string, callId: string) {
  return msg(anchor, local, id, "tool", "started", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Inspect a module" },
    toolResult: { details: { delegationId: DELEGATION, status: "completed", startedAt: 1000, completedAt: 3000 } },
  });
}
function taskWaitTool(anchor: number, local: number, id: string, callId: string) {
  return msg(anchor, local, id, "tool", "completed", {
    toolName: "TaskWait",
    toolCallId: callId,
    toolStatus: "success",
    toolResult: { details: { delegations: [{ delegationId: DELEGATION, status: "completed", startedAt: 1000, completedAt: 3000 }] } },
  });
}
function rebuildMark(id: string, throughId: string, anchor: number, local: number) {
  return {
    id,
    generation: 1,
    summaryTokens: 0,
    summarized: false,
    strategy: "task_flow",
    rebuildMode: "hybrid",
    throughMessageId: throughId,
    throughPosition: { anchor, local },
  } as never;
}

const i18n = createInstance();
const i18nReady = i18n.init({
  lng: "en",
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

/** Child rows served to the production SubagentTranscriptTab (scenario D). */
var childMessages: unknown[] = [];
/** Durable indexes start here in the scoped backend's physical space. */
const CHILD_INDEX_BASE = 10;
/** Every session.get request the production tab issued, for delivery evidence. */
var sessionGetReads: {
  id: string;
  scopeKind: string | null;
  scopeId: string | null;
  messageBefore: number | null;
  messageAround: string | null;
  messageLimit: number | null;
}[] = [];
/**
 * The one root Task record of the chain. A real scoped read is issued
 * against the parent session and returns that session's own Task row as
 * history context — the same row (same id) the parent's live array holds.
 * Two different ids for one call would build two turns over one child set.
 */
function parentTaskRecord() {
  return msg(70, 2, "tv-d-task", "tool", "", {
    toolName: "Task",
    toolCallId: TASK_CALL,
    toolStatus: "success",
    toolArgs: { agent: "explorer", description: "Run the suite", task: "Run the suite and report." },
    toolResult: { details: { delegationId: DELEGATION, agent: "explorer", status: "running", startedAt: 1000 } },
  });
}
window.piDesktop = {
  channels: IPC,
  platform: "darwin",
  invoke: async (channel: string, payload?: unknown) => {
    if (channel !== IPC.invoke.sessionGet) return { ok: true, data: undefined };
    const request = (payload ?? {}) as {
      id?: string;
      historyScope?: { kind?: string; id?: string };
      messageBefore?: number;
      messageAround?: string;
      messageLimit?: number;
    };
    const id = request.id ?? "";
    sessionGetReads.push({
      id,
      scopeKind: request.historyScope?.kind ?? null,
      scopeId: request.historyScope?.id ?? null,
      messageBefore: request.messageBefore ?? null,
      messageAround: request.messageAround ?? null,
      messageLimit: request.messageLimit ?? null,
    });
    const emptyDetail = {
      id,
      title: "Turn visibility fixture",
      source: "local",
      mode: "agent",
      createdAt: at(0),
      updatedAt: at(0),
      historyScope: request.historyScope ?? { kind: "delegation", id: DELEGATION },
      historyContext: [],
      messages: [],
      messageStart: 0,
      messageEnd: 0,
      messageCount: 0,
      hasMoreBefore: false,
      hasMoreAfter: false,
    };
    const scoped =
      id === SESSION && request.historyScope?.kind === "delegation" && request.historyScope?.id === DELEGATION;
    if (!scoped || !childMessages.length) return { ok: true, data: { session: emptyDetail } };
    const limit =
      typeof request.messageLimit === "number" && request.messageLimit > 0
        ? Math.floor(request.messageLimit)
        : childMessages.length;
    const indexes = childMessages.map((_, i) => CHILD_INDEX_BASE + i);
    let selected: number[];
    if (typeof request.messageAround === "string") {
      const atPos = childMessages.findIndex(
        (row) => (row as { id?: unknown }).id === request.messageAround,
      );
      if (atPos < 0) return { ok: true, data: { session: emptyDetail } };
      const startPos = Math.max(0, Math.min(atPos, indexes.length - limit));
      selected = indexes.slice(startPos, startPos + limit);
    } else if (typeof request.messageBefore === "number") {
      selected = indexes.filter((index) => index < request.messageBefore!).slice(-limit);
    } else {
      selected = indexes.slice(-limit);
    }
    const first = selected[0];
    const last = selected[selected.length - 1];
    return {
      ok: true,
      data: {
        session: {
          id,
          title: "Turn visibility fixture",
          source: "local",
          mode: "agent",
          createdAt: at(0),
          updatedAt: at(0),
          historyScope: { kind: "delegation", id: DELEGATION },
          historyContext: [parentTaskRecord()],
          messages: selected.map((index) => childMessages[indexes.indexOf(index)]),
          messageStart: first ?? 0,
          messageEnd: last === undefined ? 0 : last + 1,
          messageCount: indexes.length,
          hasMoreBefore: first !== undefined && indexes.some((index) => index < first),
          hasMoreAfter: last !== undefined && indexes.some((index) => index > last),
        },
      },
    };
  },
  on: () => () => undefined,
} as never;

function resetStore() {
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      sessions: [
        { id: SESSION, title: "Turn visibility fixture", source: "local", mode: "agent", createdAt: at(0), updatedAt: at(0) },
        { id: CHILD_SESSION, title: "Child visibility fixture", source: "local", mode: "agent", createdAt: at(0), updatedAt: at(0) },
      ],
      messages: [],
      isRunning: false,
      settings: { enterToSend: true, thinkingDisplayMode: "detailed", smoothStreaming: false, defaultMode: "agent", theme: "dark" },
      providers: [],
      providerModels: {},
      plugins: [],
      recentModels: [],
      retainedTranscripts: {},
      retainedSessionIds: [],
      sessionHistory: {},
      transcriptViews: {},
      sessionCompactions: {},
      sessionTodos: {},
      subagentHistory: {},
      pendingPermissions: {},
      pendingAsks: {},
      queuedPrompts: {},
      planCheckpoints: {},
      agentStatuses: {},
      runningSessions: {},
      dismissedAssistantErrorMessages: {},
    } as never);
  });
}

function setThinkingMode(mode: string) {
  flushSync(() => {
    const settings = useAppStore.getState().settings as Record<string, unknown>;
    useAppStore.setState({ settings: { ...settings, thinkingDisplayMode: mode } } as never);
  });
}

/** Render production entries into a fresh host; returns unmount cleanup. */
function renderEntries(messages: unknown[], marks: unknown[], activeTurn: boolean) {
  const host = document.createElement("div");
  host.style.cssText = "position:relative;width:880px;padding:16px";
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => errors.push(e) });
  const entries = buildTranscriptEntries(messages as never, marks as never).entries;
  const turns = entries.filter((e) => e.kind === "assistant-turn");
  const lastTurn = turns[turns.length - 1];
  flushSync(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <div>
          {entries.map((entry) => {
            const key =
              entry.kind === "compaction" ? entry.mark.id : entry.kind === "assistant-turn" ? entry.id : entry.message.id;
            return (
              <TranscriptEntryView
                key={key}
                entry={entry}
                isRunning={activeTurn}
                isActive={activeTurn && entry === lastTurn}
                sessionId={SESSION}
              />
            );
          })}
        </div>
      </I18nextProvider>,
    ),
  );
  return {
    host,
    errors,
    cleanup() {
      flushSync(() => root.unmount());
      host.remove();
    },
  };
}

async function scenarioPureEmpty() {
  // A: TaskWait, throughPosition rebuild split, lower fragment empty + model + 502.
  const anchor = 10;
  const messages = [
    msg(anchor, 0, "tv-a-user", "user", "Delegate the lookup and summarise it."),
    msg(anchor, 1, "tv-a-upper", "assistant", "Upper segment answer before the rebuild.", { modelId: "model-upper-a" }),
    taskTool(anchor, 2, "tv-a-task", "tv-a-task-call"),
    msg(anchor, 3, "tv-a-waiting", "assistant", "Waiting on the delegate."),
    taskWaitTool(anchor, 4, "tv-a-wait", "tv-a-wait-call"),
    msg(anchor, 5, "tv-a-empty", "assistant", "", { modelId: "model-lower-a", status: "error", error: error502() }),
    msg(anchor, 6, "tv-a-next-user", "user", "Next question after the failure."),
  ];
  const marks = [rebuildMark("tv-rebuild-a", "tv-a-wait", anchor, 4)];
  const view = renderEntries(messages, marks, false);
  try {
    await frames(3);
    await settle(view.host);
    const host = view.host;
    const rebuild = () => host.querySelector('[data-checkpoint-id="tv-rebuild-a"]');
    const emptyBubble = () => host.querySelector('[data-message-id="tv-a-empty"]');
    const nextRow = () => rowWithText(host, "Next question after the failure.");
    facts.aBefore = {
      rebuildHeight: heightOf(rebuild()),
      emptyBubbleHeight: heightOf(emptyBubble()),
      lowerChip: Boolean(chipWithText(host, "model-lower-a")),
      upperChip: Boolean(chipWithText(host, "model-upper-a")),
      errorCards: host.querySelectorAll(".message-error").length,
      nextRowTop: topOf(nextRow()),
      hostHeight: heightOf(host),
    };
    check(Boolean(rebuild()) && (heightOf(rebuild()) ?? 0) > 0, "A: rebuild divider is missing before dismiss");
    check(Boolean(emptyBubble()), "A: setup did not paint the empty lower fragment");
    check(Boolean(chipWithText(host, "model-lower-a")), "A: setup did not paint the lower model capsule");
    check(Boolean(chipWithText(host, "model-upper-a")), "A: setup did not paint the upper model capsule");
    check(host.querySelectorAll(".message-error").length === 1, "A: setup did not paint exactly one error card");
    const topBefore = topOf(nextRow());
    const dismiss = emptyBubble()?.querySelector(".message-error-dismiss");
    click(dismiss, "A dismiss");
    await frames(3);
    await settle(view.host);
    facts.aAfterDismiss = {
      errorCards: host.querySelectorAll(".message-error").length,
      lowerChip: Boolean(chipWithText(host, "model-lower-a")),
      upperChip: Boolean(chipWithText(host, "model-upper-a")),
      emptyBubblePresent: Boolean(emptyBubble()),
      emptyBubbleHeight: heightOf(emptyBubble()),
      rebuildHeight: heightOf(rebuild()),
      nextRowTop: topOf(nextRow()),
      hostHeight: heightOf(host),
      upperTextPresent: Boolean(rowWithText(host, "Upper segment answer before the rebuild.")),
    };
    check(host.querySelectorAll(".message-error").length === 0, "A: error card survived dismiss");
    check(!chipWithText(host, "model-lower-a"), "A: isolated model capsule survived dismiss of the only (empty) lower fragment");
    check(!emptyBubble(), "A: blank fragment bubble / message-row survived dismiss");
    check(Boolean(rebuild()) && (heightOf(rebuild()) ?? 0) > 0, "A: rebuild divider disappeared with the empty fragment");
    check(Boolean(chipWithText(host, "model-upper-a")), "A: upper model capsule disappeared");
    check(Boolean(rowWithText(host, "Upper segment answer before the rebuild.")), "A: upper answer disappeared");
    check(topBefore !== null && topOf(nextRow()) !== null && (topOf(nextRow()) ?? 0) < (topBefore ?? 0), "A: following row did not move up after the blank row vanished");
    // Mode switch: the dismissed emptiness must stay gone in compact mode too.
    setThinkingMode("compact");
    await frames(3);
    await settle(view.host);
    check(!emptyBubble() && !chipWithText(host, "model-lower-a"), "A: empty fragment/capsule returned in compact thinking mode");
    check(Boolean(chipWithText(host, "model-upper-a")) && Boolean(rebuild()), "A: upper capsule or divider lost in compact mode");
    setThinkingMode("detailed");
    await frames(3);
    await settle(view.host);
    check(!emptyBubble() && !chipWithText(host, "model-lower-a"), "A: empty fragment/capsule returned back in detailed mode");
    facts.aRenderErrors = view.errors.map(String);
    check(view.errors.length === 0, "A: React render errors: " + view.errors.map(String).join("; "));
  } finally {
    view.cleanup();
  }
}

async function scenarioMixed() {
  // B: lower segment has content after the empty error fragment.
  const anchor = 20;
  const messages = [
    msg(anchor, 0, "tv-b-user", "user", "Delegate then continue."),
    msg(anchor, 1, "tv-b-upper", "assistant", "Upper mixed answer.", { modelId: "model-upper-b" }),
    taskTool(anchor, 2, "tv-b-task", "tv-b-task-call"),
    taskWaitTool(anchor, 3, "tv-b-wait", "tv-b-wait-call"),
    msg(anchor, 4, "tv-b-empty", "assistant", "", { modelId: "model-lower-b", status: "error", error: error502() }),
    msg(anchor, 5, "tv-b-lower", "assistant", "Lower mixed answer after the failure.", { modelId: "model-lower-b" }),
    msg(anchor, 6, "tv-b-next-user", "user", "Following question."),
  ];
  const marks = [rebuildMark("tv-rebuild-b", "tv-b-wait", anchor, 3)];
  const view = renderEntries(messages, marks, false);
  try {
    await frames(3);
    await settle(view.host);
    const host = view.host;
    const emptyBubble = () => host.querySelector('[data-message-id="tv-b-empty"]');
    check(Boolean(host.querySelector('[data-checkpoint-id="tv-rebuild-b"]')), "B: rebuild divider missing before dismiss");
    check(host.querySelectorAll(".message-error").length === 1, "B: setup did not paint exactly one error card");
    click(emptyBubble()?.querySelector(".message-error-dismiss"), "B dismiss");
    await frames(3);
    await settle(view.host);
    const lowerRow = rowWithText(host, "Lower mixed answer after the failure.");
    facts.bAfterDismiss = {
      emptyBubblePresent: Boolean(emptyBubble()),
      lowerRowHeight: heightOf(lowerRow),
      rebuildPresent: Boolean(host.querySelector('[data-checkpoint-id="tv-rebuild-b"]')),
      upperChip: Boolean(chipWithText(host, "model-upper-b")),
      lowerChip: Boolean(chipWithText(host, "model-lower-b")),
    };
    check(!emptyBubble(), "B: empty fragment bubble survived dismiss inside a mixed turn");
    check(Boolean(lowerRow) && (heightOf(lowerRow) ?? 0) > 0, "B: content-bearing lower segment disappeared with the empty fragment");
    check(Boolean(host.querySelector('[data-checkpoint-id="tv-rebuild-b"]')), "B: rebuild divider disappeared");
    check(Boolean(chipWithText(host, "model-upper-b")), "B: upper model capsule disappeared");
    check(Boolean(chipWithText(host, "model-lower-b")), "B: lower model capsule disappeared although its segment has content");
    facts.bRenderErrors = view.errors.map(String);
    check(view.errors.length === 0, "B: React render errors: " + view.errors.map(String).join("; "));
  } finally {
    view.cleanup();
  }
}

async function scenarioLive() {
  // C: streaming + thinking + running tool + process disclosure + image.
  const anchor = 30;
  const messages = [
    msg(anchor, 0, "tv-c-user", "user", "Look at this screenshot and the files.", {
      attachments: [{ kind: "image", name: "shot.png", ref: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" }],
    }),
    msg(anchor, 1, "tv-c-think", "assistant", "", {
      thinking: "Inspecting the workspace files.",
      thinkingStatus: "streaming",
      status: "streaming",
    }),
    msg(anchor, 2, "tv-c-tool", "tool", "", {
      toolName: "Bash",
      toolCallId: "tv-c-tool-call",
      toolStatus: "running",
      toolArgs: { command: "npm test" },
    }),
    msg(anchor, 3, "tv-c-answer", "assistant", "Streaming answer fragment for the live turn.", {
      status: "streaming",
      modelId: "model-live-c",
    }),
  ];
  const view = renderEntries(messages, [], true);
  try {
    await frames(3);
    await settle(view.host);
    const host = view.host;
    const process = host.querySelector(".turn-process");
    const header = process?.querySelector(".tool-activity-header");
    const body = process?.querySelector(".turn-process-body");
    const imageChip = host.querySelector(".message-attachment-image-chip");
    facts.cLive = {
      streamingRow: Boolean(host.querySelector(".message-row.assistant-turn.streaming")),
      thinkingVisible: (host.textContent ?? "").includes("Inspecting the workspace files."),
      toolRowPresent: Boolean(host.querySelector('[data-message-id="tv-c-tool"]')),
      toolRowHeight: heightOf(host.querySelector('[data-message-id="tv-c-tool"]')),
      streamTextPresent: (host.textContent ?? "").includes("Streaming answer fragment"),
      modelChipWhileActive: Boolean(chipWithText(host, "model-live-c")),
      imageChipHeight: heightOf(imageChip),
      processExpanded: header?.getAttribute("aria-expanded"),
      processBodyHidden: (body as HTMLElement | null)?.hidden,
      processLabel: process?.querySelector(".tool-activity-label")?.textContent ?? "",
    };
    check(Boolean(host.querySelector(".message-row.assistant-turn.streaming")), "C: live turn row is not marked streaming");
    check((host.textContent ?? "").includes("Streaming answer fragment"), "C: streaming fragment text missing");
    check((host.textContent ?? "").includes("Inspecting the workspace files."), "C: active thinking text missing from the open process");
    check(Boolean(host.querySelector('[data-message-id="tv-c-tool"]')), "C: running tool row missing");
    check((heightOf(host.querySelector('[data-message-id="tv-c-tool"]')) ?? 0) > 0, "C: running tool row has no height");
    check(!chipWithText(host, "model-live-c"), "C: model capsule painted while the turn is still active");
    check(Boolean(imageChip) && (heightOf(imageChip) ?? 0) > 0, "C: image attachment chip missing or zero-height");
    check(header?.getAttribute("aria-expanded") === "true", "C: process disclosure did not start expanded");
    click(header, "C process collapse");
    await frames(3);
    facts.cCollapsed = {
      expanded: header?.getAttribute("aria-expanded"),
      bodyHidden: (body as HTMLElement | null)?.hidden,
    };
    check(header?.getAttribute("aria-expanded") === "false", "C: process disclosure did not collapse on click");
    check((body as HTMLElement | null)?.hidden === true, "C: collapsed process body is not hidden");
    click(header, "C process reopen");
    await frames(3);
    check(header?.getAttribute("aria-expanded") === "true", "C: process disclosure did not reopen on second click");
    facts.cRenderErrors = view.errors.map(String);
    check(view.errors.length === 0, "C: React render errors: " + view.errors.map(String).join("; "));
  } finally {
    view.cleanup();
  }
}

async function scenarioWaiting() {
  // C2: waiting-model lane through the production ChatTranscript.
  const host = document.createElement("div");
  host.style.cssText = "position:relative;width:880px;height:640px;display:flex;flex-direction:column";
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, { onUncaughtError: (e) => errors.push(e) });
  const messages = [
    msg(50, 0, "tv-w-user", "user", "Wait for the model."),
    msg(50, 1, "tv-w-answer", "assistant", "Done waiting."),
  ];
  const paint = () =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <ChatTranscript sessionId={SESSION} messages={messages as never} isRunning />
      </I18nextProvider>,
    );
  try {
    flushSync(() => {
      useAppStore.setState({
        agentStatuses: {
          [SESSION]: { sessionId: SESSION, isRunning: true, pendingToolConfirmations: 0, activity: { phase: "waiting-model", since: Date.now() } },
        },
      } as never);
      paint();
    });
    await frames(4);
    await settle(host);
    const waiting = host.querySelector('[data-testid="run-activity-indicator"]');
    facts.cWaiting = { present: Boolean(waiting), text: waiting?.textContent ?? "", height: heightOf(waiting) };
    check(Boolean(waiting), "C2: waiting-model runtime indicator missing");
    check(((waiting?.textContent ?? "").trim().length > 0), "C2: waiting-model indicator has no label");
    flushSync(() => {
      useAppStore.setState({
        agentStatuses: { [SESSION]: { sessionId: SESSION, isRunning: true, pendingToolConfirmations: 0, activity: undefined } },
      } as never);
      paint();
    });
    await frames(4);
    await settle(host);
    facts.cWaitingCleared = { fallbackPresent: Boolean(host.querySelector('[data-testid="working-indicator"]')) };
    check(Boolean(host.querySelector('[data-testid="working-indicator"]')), "C2: clearing the phase did not restore the fallback indicator");
    facts.cWaitingErrors = errors.map(String);
    check(errors.length === 0, "C2: React render errors: " + errors.map(String).join("; "));
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    flushSync(() => useAppStore.setState({ agentStatuses: {} } as never));
  }
}

async function scenarioSubagent() {
  // D: production SubagentTranscriptTab; empty child 502 fragment dismiss.
  sessionGetReads = [];
  const child = (local: number, id: string, role: string, content: string, extra: Record<string, unknown> = {}) =>
    msg(60, local, id, role, content, { parentToolCallId: TASK_CALL, ...extra });
  // Longer than the row window can mount at once (cap 128 units incl. the
  // prompt), so the empty fragment can leave the mounted slice and its
  // height accounting falls to the spacers. Filler rows are uniform so the
  // median height estimate cannot drift between slice positions.
  const fillerCount = 170;
  const longError = {
    code: "HTTP_502",
    message: "502 Bad Gateway: upstream model unavailable. ".repeat(8),
    retriable: true,
  };
  childMessages = [
    child(1, "tv-child-prelim", "assistant", "Child preliminary answer."),
    child(2, "tv-child-empty", "assistant", "", { modelId: "model-child-502", status: "error", error: longError }),
    child(3, "tv-child-tool", "tool", "suite passed", {
      toolName: "Bash",
      toolCallId: "tv-child-tool-call",
      toolStatus: "success",
      toolArgs: { command: "npm test" },
    }),
    ...Array.from({ length: fillerCount }, (_, i) =>
      child(4 + i, "tv-child-filler-" + i, "assistant", "Filler row " + i + " checks a module.", {
        createdAt: new Date(Date.UTC(2026, 8, 13, 0, 0, 30) + i * 1000).toISOString(),
      }),
    ),
    child(4 + fillerCount, "tv-child-final", "assistant", "Child final answer.", {
      createdAt: new Date(Date.UTC(2026, 8, 13, 0, 0, 30) + fillerCount * 1000).toISOString(),
    }),
  ];
  // The delegate tab reads the parent session (its active session): the
  // scoped read is issued against SESSION, and the live parent array holds
  // the same single Task row the read returns as history context.
  flushSync(() => {
    useAppStore.setState({
      activeSessionId: SESSION,
      messages: [
        msg(70, 0, "tv-d-user", "user", "Run the suite"),
        msg(70, 1, "tv-d-answer", "assistant", "Starting the delegate."),
        parentTaskRecord(),
      ],
    } as never);
  });
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;align-items:stretch";
  document.body.append(host);
  const panel = document.createElement("div");
  panel.className = "work-panel";
  panel.style.cssText = "display:flex;flex-direction:column;min-height:0;height:700px;width:420px";
  const body = document.createElement("div");
  body.className = "work-panel-body";
  body.style.cssText = "position:relative;display:flex;min-height:0;flex:1;flex-direction:column;aspect-ratio:auto";
  const pane = document.createElement("div");
  pane.className = "work-panel-tabpane";
  pane.style.cssText = "display:flex;min-height:0;flex:1;flex-direction:column";
  host.append(panel);
  panel.append(body);
  body.append(pane);
  const errors: unknown[] = [];
  const root = createRoot(pane, { onUncaughtError: (e) => errors.push(e) });
  try {
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <SubagentTranscriptTab delegationId={DELEGATION} />
        </I18nextProvider>,
      ),
    );
    const scrollerEl = () => host.querySelector<HTMLElement>(".subagent-transcript-scroll");
    const listEl = () => host.querySelector<HTMLElement>(".subagent-transcript-list");
    const prelimWrapper = () => host.querySelector('[data-subagent-row-key="answer-tv-child-prelim"]');
    const waitForRows = async (pred: () => boolean) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (pred()) return true;
        await frames(1);
        await settle(host);
      }
      return pred();
    };
    const scrollTo = async (value: number) => {
      const el = scrollerEl();
      if (!el) return;
      // A reader wheel gesture releases the pane's tail follow; a bare
      // programmatic offset without it is repinned to the bottom.
      el.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: value < el.scrollTop ? -240 : 240,
          bubbles: true,
          cancelable: true,
        }),
      );
      el.scrollTop = value;
      el.dispatchEvent(new Event("scroll", { bubbles: true }));
      await frames(3);
      await settle(host);
    };
    const scrollToTop = () => scrollTo(0);
    const scrollToBottom = async () => {
      const el = scrollerEl();
      if (el) await scrollTo(el.scrollHeight);
    };
    const EMPTY_UNIT_INDEX = 2; // prompt=0, prelim=1, empty=2 in transcriptUnits
    const snapshotRows = () => {
      const el = scrollerEl();
      const list = listEl();
      const prelimW = prelimWrapper();
      const toolW = host.querySelector('[data-subagent-row-key="tool-tv-child-tool"]');
      const scrollerRect = el?.getBoundingClientRect();
      const relTop = (node: Element | null) =>
        node && scrollerRect && el
          ? node.getBoundingClientRect().top - scrollerRect.top + el.scrollTop
          : null;
      const spacers = [...host.querySelectorAll<HTMLElement>(".subagent-transcript-spacer")].map(
        (node) => Math.round(heightOf(node) ?? 0),
      );
      return {
        scrollTop: el ? Math.round(el.scrollTop) : null,
        scrollHeight: el ? el.scrollHeight : null,
        clientHeight: el ? el.clientHeight : null,
        spacers,
        spacerSum: spacers.reduce((sum, n) => sum + n, 0),
        windowStart: list?.getAttribute("data-window-start") ?? null,
        windowEnd: list?.getAttribute("data-window-end") ?? null,
        loaded: list?.getAttribute("data-hydration-loaded") ?? null,
        mounted: list?.getAttribute("data-hydration-mounted") ?? null,
        pending: list?.getAttribute("data-hydration-state") ?? null,
        emptyWrapperPresent: Boolean(host.querySelector('[data-subagent-row-key="answer-tv-child-empty"]')),
        gapPrelimToTool:
          prelimW && toolW
            ? Math.round(toolW.getBoundingClientRect().top - prelimW.getBoundingClientRect().bottom)
            : null,
        prelimTopRel: relTop(prelimW),
        toolTopRel: relTop(toolW),
        finalPresent: Boolean(host.querySelector('[data-message-id="tv-child-final"]')),
      };
    };
    await settle(host);
    // The first mount is the tail slice; scroll to the head so the empty
    // fragment enters the slice and can be measured and dismissed there.
    await scrollToTop();
    const painted = await waitForRows(() =>
      Boolean(host.querySelector('[data-message-id="tv-child-empty"]')),
    );
    await settle(host);
    const emptyWrapper = () => host.querySelector('[data-subagent-row-key="answer-tv-child-empty"]');
    const nextWrapper = () => host.querySelector('[data-subagent-row-key="tool-tv-child-tool"]');
    const duplicatesOf = (values: (string | null)[]) => {
      const counts = new Map<string, number>();
      for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
      return [...counts.entries()].filter(([, n]) => n > 1).map(([value, n]) => value + "x" + n);
    };
    const paintedIdsBefore = [...host.querySelectorAll("[data-message-id]")].map((el) => el.getAttribute("data-message-id"));
    const rowKeysBefore = [...host.querySelectorAll("[data-subagent-row-key]")].map((el) => el.getAttribute("data-subagent-row-key"));
    const hydrationList = host.querySelector(".subagent-transcript-list");
    facts.dBefore = {
      painted,
      emptyWrapperHeight: heightOf(emptyWrapper()),
      nextWrapperTop: topOf(nextWrapper()),
      errorCards: host.querySelectorAll(".message-error").length,
      errorCardSections: [...host.querySelectorAll(".message-error")].map((el) =>
        el.closest('[data-testid="subagent-live-activity"]')
          ? "live-activity"
          : el.closest(".subagent-transcript-list")
            ? "transcript-list"
            : "other",
      ),
      paintedIds: paintedIdsBefore,
      duplicateMessageIds: duplicatesOf(paintedIdsBefore),
      rowKeys: rowKeysBefore,
      duplicateRowKeys: duplicatesOf(rowKeysBefore),
      hydration: hydrationList
        ? {
            state: hydrationList.getAttribute("data-hydration-state"),
            loaded: hydrationList.getAttribute("data-hydration-loaded"),
            mounted: hydrationList.getAttribute("data-hydration-mounted"),
            windowStart: hydrationList.getAttribute("data-window-start"),
            windowEnd: hydrationList.getAttribute("data-window-end"),
          }
        : null,
      sessionGetReads: [...sessionGetReads],
      paneScrollHeight: pane.scrollHeight,
    };
    check(painted, "D: delegate tab never painted the empty child fragment");
    check(host.querySelectorAll(".message-error").length === 1, "D: setup did not paint exactly one child error card");
    check(
      facts.dBefore.duplicateMessageIds.length === 0 && facts.dBefore.duplicateRowKeys.length === 0,
      "D: setup painted duplicate child rows: " +
        [...facts.dBefore.duplicateMessageIds, ...facts.dBefore.duplicateRowKeys].join(", "),
    );
    const topBefore = topOf(nextWrapper());
    click(host.querySelector('[data-message-id="tv-child-empty"]')?.querySelector(".message-error-dismiss"), "D dismiss");
    await frames(4);
    await settle(host);
    const afterHeight = heightOf(emptyWrapper());
    const prelim = host.querySelector('[data-message-id="tv-child-prelim"]');
    const tool = host.querySelector('[data-message-id="tv-child-tool"]');
    const final = host.querySelector('[data-message-id="tv-child-final"]');
    facts.dAfterDismiss = {
      errorCards: host.querySelectorAll(".message-error").length,
      emptyWrapperPresent: Boolean(emptyWrapper()),
      emptyWrapperHeight: afterHeight,
      emptyAnchorPresent: Boolean(host.querySelector('[data-message-id="tv-child-empty"]')),
      nextWrapperTop: topOf(nextWrapper()),
      paneScrollHeight: pane.scrollHeight,
      prelimHeight: heightOf(prelim?.closest(".message-row") ?? prelim),
      toolHeight: heightOf(tool?.closest(".message-row") ?? tool),
      finalHeight: heightOf(final?.closest(".message-row") ?? final),
      paintedIds: [...host.querySelectorAll("[data-message-id]")].map((el) => el.getAttribute("data-message-id")),
      duplicateMessageIds: duplicatesOf(
        [...host.querySelectorAll("[data-message-id]")].map((el) => el.getAttribute("data-message-id")),
      ),
      sessionGetReads: [...sessionGetReads],
    };
    check(host.querySelectorAll(".message-error").length === 0, "D: child error card survived dismiss");
    check(afterHeight === null || afterHeight === 0, "D: empty MeasuredRow still occupies height after dismiss");
    // Tolerance sits above sub-pixel drift accumulated over ~150 spacer
    // rows (observed 9px) and below one median filler row (~42px), so a
    // hidden unit counted at the estimate still fails this check.
    check(topBefore === null || afterHeight === 0 || (topOf(nextWrapper()) ?? 0) < (topBefore ?? 0), "D: following child row did not move up");
    check(Boolean(prelim) && (host.textContent ?? "").includes("Child preliminary answer."), "D: non-empty preliminary child row disappeared");
    check(Boolean(tool), "D: non-empty child tool row disappeared");
    // Final row is outside the head slice in a long history; it is asserted
    // below at the tail slice instead of here.
    const HEIGHT_TOLERANCE = 20;
    const topSnapshot = snapshotRows();
    facts.dTopAfterDismiss = topSnapshot;
    await scrollToBottom();
    const awayOk = await waitForRows(() => {
      const start = Number(listEl()?.getAttribute("data-window-start") ?? "0");
      return !emptyWrapper() && start > EMPTY_UNIT_INDEX;
    });
    await settle(host);
    const awaySnapshot = snapshotRows();
    facts.dAway = { ...awaySnapshot, sliceMovedAway: awayOk };
    setThinkingMode("compact");
    await frames(3);
    await settle(host);
    const awayCompactSnapshot = snapshotRows();
    facts.dAwayCompact = awayCompactSnapshot;
    setThinkingMode("detailed");
    await frames(3);
    await settle(host);
    await scrollToTop();
    const backOk = await waitForRows(() => Boolean(prelimWrapper()) && Boolean(nextWrapper()));
    await settle(host);
    const backSnapshot = snapshotRows();
    facts.dBackTop = { ...backSnapshot, neighboursRemounted: backOk };
    const heightDiff = (a: number | null, b: number | null) =>
      a === null || b === null ? null : Math.abs(a - b);
    const awayDiff = heightDiff(awaySnapshot.scrollHeight, topSnapshot.scrollHeight);
    const backDiff = heightDiff(backSnapshot.scrollHeight, topSnapshot.scrollHeight);
    const compactDiff = heightDiff(awayCompactSnapshot.scrollHeight, awaySnapshot.scrollHeight);
    facts.dSliceAccounting = {
      tolerance: HEIGHT_TOLERANCE,
      beforeEmptyHeight: facts.dBefore.emptyWrapperHeight,
      topScrollHeight: topSnapshot.scrollHeight,
      awayScrollHeight: awaySnapshot.scrollHeight,
      backScrollHeight: backSnapshot.scrollHeight,
      awayDiff,
      backDiff,
      compactDiff,
      topGap: topSnapshot.gapPrelimToTool,
      backGap: backSnapshot.gapPrelimToTool,
      awayWindowStart: awaySnapshot.windowStart,
      backWindowStart: backSnapshot.windowStart,
    };
    check(awayOk, "D: empty unit never left the mounted slice when scrolling away");
    check(awaySnapshot.finalPresent, "D: non-empty final child row disappeared at the tail slice");
    check(backOk, "D: neighbours did not remount after scrolling back to the top");
    check(
      awayDiff !== null && awayDiff <= HEIGHT_TOLERANCE,
      "D: hidden empty unit regained spacer height away from slice (away-top diff=" + awayDiff + "px, dismissed height=" + String(facts.dBefore.emptyWrapperHeight) + "px)",
    );
    check(
      compactDiff !== null && compactDiff <= HEIGHT_TOLERANCE,
      "D: thinking-mode switch changed scroller height while unit hidden (diff=" + compactDiff + "px)",
    );
    check(
      backDiff !== null && backDiff <= HEIGHT_TOLERANCE,
      "D: scroller height after returning to top differs from after-dismiss (diff=" + backDiff + "px)",
    );
    check(
      backSnapshot.gapPrelimToTool !== null && Math.abs(backSnapshot.gapPrelimToTool) <= 4,
      "D: blank gap between neighbouring child rows after return (gap=" + String(backSnapshot.gapPrelimToTool) + "px)",
    );
    check(backSnapshot.emptyWrapperPresent === false, "D: hidden empty unit remounted after returning to top");
    facts.dRenderErrors = errors.map(String);
    check(errors.length === 0, "D: React render errors: " + errors.map(String).join("; "));
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
}

globalThis.turnVisibilityProbe = async () => {
  document.documentElement.dataset.theme = "dark";
  failures = [];
  facts = {};
  resetStore();
  try {
    await i18nReady;
  } catch {
    // i18n init rejection surfaces as missing labels; render errors below still fail.
  }
  await scenarioPureEmpty();
  await scenarioMixed();
  await scenarioLive();
  await scenarioWaiting();
  setThinkingMode("detailed");
  await scenarioSubagent();
  return { ok: failures.length === 0, failures, facts, environment: { platform: navigator.platform, userAgent: navigator.userAgent } };
};
`;

try {
  await writeFile(join(temp, "fixture.tsx"), FIXTURE.replaceAll("__TV_ROOT__", root));
  await build({
    entryPoints: [join(temp, "fixture.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": '{"DEV":false,"MODE":"production"}',
    },
    loader: { ".css": "empty" },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      i18next: join(root, "apps/desktop/node_modules/i18next"),
      "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: [
      {
        name: "local-url-assets",
        setup(build) {
          build.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
            path: join(resolveDir, path.slice(0, -4)),
            namespace: "local-url-asset",
          }));
          build.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({
            contents: await readFile(path),
            loader: "file",
          }));
        },
      },
    ],
  });

  const renderer = join(root, "apps/desktop/out/renderer");
  const appHtml = await readFile(join(renderer, "index.html"), "utf8");
  const css = [...appHtml.matchAll(/href="([^" ]+\.css)"/g)].map((m) => m[1]);
  assert(css.length, `Build the renderer of ${root} first (pnpm build:js) before this check`);
  await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
  await writeFile(
    join(temp, "index.html"),
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:"><title>Turn visibility regression</title>${css.map((p) => `<link rel="stylesheet" href="${p}">`).join("")}<script src="renderer.js"></script>`,
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    await window.webContents.executeJavaScript("window.addEventListener('error', event => console.error(event.error?.stack ?? event.message)); window.addEventListener('unhandledrejection', event => console.error(event.reason?.stack ?? String(event.reason)));");
    const result = await window.webContents.executeJavaScript("globalThis.turnVisibilityProbe()");
    try { fs.writeFileSync(${JSON.stringify(screenshotPath)}, (await window.capturePage()).toPNG()); } catch {}
    console.log("TURN_VISIBILITY_PROBE " + JSON.stringify(result));
    app.quit();
  } catch (error) {
    console.error("TURN_VISIBILITY_PROBE " + JSON.stringify({ ok: false, failures: [String(error?.stack ?? error)] }));
    app.exit(1);
  }
});
`,
  );

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 180_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  const line = output.split(/\r?\n/).find((l) => l.startsWith("TURN_VISIBILITY_PROBE "));
  assert(line, `renderer returned no probe result (exit=${code}): ${output.slice(-4000)}`);
  const result = JSON.parse(line.slice("TURN_VISIBILITY_PROBE ".length));
  console.log("TURN_VISIBILITY_PROBE " + JSON.stringify(result));
  console.log("TURN_VISIBILITY_SCREENSHOT " + screenshotPath);
  assert.equal(code, 0, output.slice(-6000));
  assert.equal(result.ok, true, "turn visibility checks failed:\n- " + (result.failures ?? []).join("\n- "));
  assert.deepEqual(result.failures ?? [], []);
} finally {
  await rm(temp, { recursive: true, force: true });
}
