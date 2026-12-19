/**
 * Delegate panel mounted-row probe.
 *
 * Mounts the real `ChatTranscript`/`SubagentDock` beside the real `WorkPanel`
 * delegate tab in a 1400x900 shell with the application's real stylesheet.
 * `session.get` is stubbed to answer one bounded delegation-scoped page
 * (`__PAGE_ROWS__`, 500 or 3500) plus a live selected row and a live sibling
 * row; the probe streams synthetic deltas to the selected agent and to the
 * sibling, with the panel closed and open.
 *
 * The contract under test is DOM size, not timing: the loaded history stays
 * the full scoped page, while the rows actually mounted inside
 * `.subagent-transcript-list` must stay under a fixed cap (asserted by the
 * launcher) at both page sizes, the current tail must stay readable, and a
 * sibling stream must not touch the panel. Timings/CDP are reported by the launcher for comparison only.
 *
 * Keyboard extension (same fixture, panel open): the real
 * `useComposerDraft` + `ComposerInput` pair (as in `composer-caret.tsx`) is
 * mounted in a fixed host below the shell. The launcher issues real
 * Chromium keys (`webContents.sendInputEvent`) one at a time under five
 * background conditions — idle, own (selected) stream, sibling stream,
 * tool-intensive (real `tool_start`/`tool_end` envelopes), and
 * interleaved-during-input (a bounded per-key scheduler that keeps sending
 * own + sibling deltas and main-transcript tool pairs on successive actual
 * frames across the measured keydown -> visible -> next-frame window; the
 * tool pairs carry no agent linkage, so they are reported as interleaved
 * main-transcript tool events beside the two active agents, never as
 * attributed to either agent) — and this probe
 * stamps, on the page clock: keydown capture -> first rAF where the typed
 * text is visible in the editor -> the following rAF. Percentiles are
 * reported, never gated; sample counts, final draft text, tool-event
 * application, and sibling panel isolation are deterministic assertions.
 */
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { IPC, type SessionDetail, type UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { useComposerDraft, type ComposerDraftController } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerDraft";
import { ComposerInput } from "../../apps/desktop/src/features/chat/composer/ComposerInput";
import { readEditorValue } from "../../apps/desktop/src/features/chat/composer/editor";
import { AT, AT_MS } from "./transcript-event-fixture";

declare const __PAGE_ROWS__: number;
declare global {
  var transcriptEventPanelProbe: {
    runScenario: (index: number) => Promise<unknown>;
    runKeyboardPhase: (phase: string) => Promise<unknown>;
    keyboardSample: (seq: number) => { visibleAt: number | null; nextFrameAt: number | null; draftAtVisible: string | null };
    teardown: () => Promise<unknown>;
  };
}
/** Launcher -> page: real-key requests arrive as console lines (caret-probe pattern). */
const KEY_PHASE_PREFIX = "PI_PANEL_KEYPHASE:";
const KEY_DONE_PREFIX = "PI_PANEL_KEYDONE:";

const SESSION = "panel-perf";
const SEL_CALL = "call-sel";
const SEL_DELEGATION = "d-sel";
const SIB_CALL = "call-sib";
const BACKGROUND = 1427;
const PAGE_ROWS = __PAGE_ROWS__;
const EXPECTED_LOADED_MIN = PAGE_ROWS + 2; // scoped page + context row + live row
const DELTA_FRAMES = 30;
const SHELL_WIDTH = 1400;
const SHELL_HEIGHT = 900;
// Production row roots inside the panel list (SubagentTranscriptRows).
const ROW_SEL = ".message-row, .tool-row";

const failures: string[] = [];
const reads: unknown[] = [];
const errors: unknown[] = [];

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function settle(count = 3) {
  for (let i = 0; i < count; i += 1) await frame();
}
const round2 = (v: number) => Math.round(v * 100) / 100;
function frameSummary(latencies: number[], gaps: number[]) {
  const sorted = [...latencies].sort((a, b) => a - b);
  const at = (f: number) => round2(sorted[Math.min(sorted.length - 1, Math.round(f * (sorted.length - 1)))] ?? 0);
  return {
    meanMs: latencies.length ? round2(latencies.reduce((s, v) => s + v, 0) / latencies.length) : 0,
    p95Ms: at(0.95),
    maxMs: round2(sorted.at(-1) ?? 0),
    gapMaxMs: round2(gaps.reduce((m, g) => Math.max(m, g), 0)),
    gapsOver50ms: gaps.filter((g) => g > 50).length,
  };
}
/**
 * Nearest-rank percentiles (no interpolation): p50/p95/p99 of `values`,
 * plus count/min/max/mean. Empty input reports count 0 and nulls — the
 * launcher treats a missing sample as a correctness failure, not a 0 ms.
 */
function percentileStats(values: number[]) {
  if (values.length === 0) return { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, minMs: null, maxMs: null, meanMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (f: number) => round2(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(f * sorted.length) - 1))] ?? 0);
  return {
    count: sorted.length,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    p99Ms: at(0.99),
    minMs: round2(sorted[0]!),
    maxMs: round2(sorted.at(-1) ?? 0),
    meanMs: round2(sorted.reduce((s, v) => s + v, 0) / sorted.length),
  };
}

// ---------- fixture ----------
function msg(id: string, role: UiMessage["role"], content: string, extra: Partial<UiMessage> = {}): UiMessage {
  return { id, role, content, createdAt: AT, status: "complete", ...extra } as UiMessage;
}
function taskRow(id: string, callId: string, delegationId: string, title: string): UiMessage {
  return msg(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "running",
    status: "streaming",
    toolArgs: { agent: "explorer", description: title, task: "Synthetic delegation brief." },
    toolResult: {
      details: { delegationId, agent: "explorer", status: "running", startedAt: AT_MS, turns: 3, toolCalls: 4, contextTokens: 12_000 },
    },
  });
}
function makeMessages(): UiMessage[] {
  const rows: UiMessage[] = [msg("u-1", "user", "Investigate the synthetic chains")];
  for (let i = 0; i < BACKGROUND; i += 1) {
    rows.push(
      i % 2 === 0
        ? msg(`bg-${i}`, "assistant", `Background row ${i}. ` + "Synthetic history line. ".repeat(4))
        : msg(`bg-${i}`, "user", `Background prompt ${i}`),
    );
  }
  rows.push(taskRow("sel-task-row", SEL_CALL, SEL_DELEGATION, "Selected chain"));
  rows.push(taskRow("sib-task-row", SIB_CALL, "d-sib", "Sibling chain"));
  rows.push(msg("sel-live", "assistant", "Selected live start", { parentToolCallId: SEL_CALL, agentName: "explorer", status: "streaming" }));
  rows.push(msg("sib-live", "assistant", "Sibling live start", { parentToolCallId: SIB_CALL, agentName: "explorer", status: "streaming" }));
  rows.push(msg("main-tail", "assistant", "Main tail start", { status: "streaming" }));
  return rows;
}
function scopedDetail(): SessionDetail {
  return {
    id: SESSION,
    title: "Panel perf fixture",
    source: "local",
    mode: "agent",
    createdAt: AT,
    updatedAt: AT,
    historyScope: { kind: "delegation", id: SEL_DELEGATION },
    messages: Array.from({ length: PAGE_ROWS }, (_, i) =>
      msg(`child-sel-${i}`, "assistant", `Selected row ${i}: ` + "synthetic chain content. ".repeat(i % 25 === 0 ? 30 : i % 7 === 0 ? 6 : 2), {
        parentToolCallId: SEL_CALL,
        agentName: "explorer",
      }),
    ),
    historyRuns: [{ callId: SEL_CALL, taskMessageId: "sel-task-row", taskIndex: 0, firstChildIndex: 0 }],
    historyContext: [taskRow("sel-task-row", SEL_CALL, SEL_DELEGATION, "Selected chain")],
    messageStart: 0,
    messageEnd: PAGE_ROWS,
    messageCount: PAGE_ROWS,
    hasMoreBefore: false,
    hasMoreAfter: false,
  } as unknown as SessionDetail;
}
window.piDesktop = {
  channels: IPC,
  platform: "darwin",
  invoke: async (channel: string, payload?: unknown) => {
    if (channel !== IPC.invoke.sessionGet) return { ok: true, data: undefined };
    reads.push(payload);
    return { ok: true, data: { session: scopedDetail() } };
  },
  on: () => () => undefined,
} as unknown as typeof window.piDesktop;

// ---------- shell (finite viewport from the real stylesheet) ----------
document.documentElement.dataset.theme = "dark";
document.documentElement.dataset.platform = "darwin";
const shell = document.createElement("div");
shell.className = "app-shell";
shell.style.cssText = `display:flex;flex-direction:row;width:${SHELL_WIDTH}px;height:${SHELL_HEIGHT}px;min-height:0;`;
document.body.append(shell);
const mainPane = document.createElement("section");
mainPane.className = "main-pane";
const mainHost = document.createElement("div");
mainHost.style.cssText = "display:flex;flex-direction:column;flex:1;min-height:0;min-width:0";
mainPane.append(mainHost);
// WorkPanel is a flex item sized by `--work-panel-width` from the store; the
// slot must keep the row/height chain intact for a finite panel viewport.
const panelSlot = document.createElement("div");
panelSlot.style.cssText = "display:flex;flex-direction:row;align-items:stretch;min-height:0;min-width:0;height:100%";
shell.append(mainPane, panelSlot);
// Real ComposerInput host (keyboard phase): fixed strip below the 900px
// shell so the shell/panel geometry above is untouched. Hidden overflow is
// fine — visibility here means "typed text is in the editor DOM".
const composerHost = document.createElement("div");
composerHost.style.cssText = "position:fixed;left:0;bottom:0;width:900px;height:120px;overflow:hidden;background:#181818;z-index:10";
document.body.append(composerHost);
let composerRoot: Root | null = null;
let composerController: ComposerDraftController | null = null;
const noop = () => {};
const probeT = ((key: string) => key) as never;
function ComposerSurface() {
  const draft = useComposerDraft({
    variant: "docked",
    activeSessionId: SESSION,
    workspacePath: "/panel-perf-workspace",
    sessions: [{ id: SESSION }],
    composerPrefill: null,
    clearComposerPrefill: noop,
    t: probeT,
    invalidateComposerTransforms: noop,
    inputBlocked: false,
  });
  composerController = draft;
  return (
    <ComposerInput
      inputRef={draft.ref}
      value={draft.value}
      placeholderText=""
      placeholderKey="panel-perf"
      inputBlocked={false}
      pasting={false}
      enterToSend={false}
      runActive={false}
      onPaste={noop}
      onSubmit={noop}
      onInsertNewline={() => draft.insertNewlineInEditor()}
      onHistoryNavigate={() => false}
      onInput={(source, caret) => draft.handleInput(source, caret)}
      onActivateReference={noop}
      onCompositionStart={() => draft.setComposing(true)}
      onCompositionEnd={() => draft.setComposing(false)}
      onSettledInput={() => draft.setComposing(false)}
      onFocus={noop}
      onBlur={noop}
    />
  );
}
const composerEditorEl = () => composerHost.querySelector<HTMLElement>(".composer-input");

function Surface() {
  const sessionId = useAppStore((state) => state.activeSessionId);
  const messages = useAppStore((state) => state.messages);
  const running = useAppStore((state) => (sessionId ? state.runningSessions[sessionId] === true : false));
  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <ChatTranscript key={sessionId} sessionId={sessionId} messages={messages} isRunning={running} />
      {sessionId ? <SubagentDock sessionId={sessionId} /> : null}
    </div>
  );
}

// ---------- observation ----------
let messageCommits = 0;
useAppStore.subscribe((state, prev) => {
  if (state.messages !== prev.messages) messageCommits += 1;
});
let panelMutations = 0;
new MutationObserver((rs) => {
  panelMutations += rs.length;
}).observe(panelSlot, { subtree: true, childList: true, characterData: true, attributes: true });

const listEl = () => panelSlot.querySelector<HTMLElement>(".subagent-transcript-list");
const scrollerEl = () => panelSlot.querySelector<HTMLElement>(".subagent-transcript-scroll");
const tailRow = () =>
  panelSlot.querySelector<HTMLElement>('.subagent-transcript-list .message-row.assistant[data-message-id="sel-live"]');
/** Rows actually mounted in the panel list right now (production selector). */
function mountedRows(): number {
  const list = listEl();
  return list ? list.querySelectorAll(ROW_SEL).length : 0;
}
function loadedAttr(): number | null {
  const raw = listEl()?.getAttribute("data-hydration-loaded");
  const value = raw == null ? null : Number(raw);
  return value == null || !Number.isFinite(value) ? null : value;
}
async function ensureTailReadable() {
  const scroller = scrollerEl();
  const tail = tailRow();
  if (!scroller || !tail) return { present: false, atBottom: false, intersects: false, bottomWithin: false };
  scroller.scrollTop = scroller.scrollHeight;
  await settle(2);
  const sr = scroller.getBoundingClientRect();
  const tr = tail.getBoundingClientRect();
  return {
    present: true,
    atBottom: Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 2,
    intersects: tr.bottom > sr.top && tr.top < sr.bottom,
    bottomWithin: tr.bottom <= sr.bottom + 1,
  };
}
/**
 * Reader wheeling up through the loaded panel in steps (the native scroll a
 * wheel produces, dispatched as wheel+scroll pairs). Regression drive: the
 * row-window reconcile used to re-enter itself synchronously from its own
 * layout-effect publish, so one scroll step could nest commits until React
 * stopped the cascade (#185) on a long page. The slice must travel upward
 * across frames, stay bounded, and settle without a render error.
 */
async function driveWheelUpThroughPanel() {
  const startOf = () => Number(listEl()?.getAttribute("data-window-start") ?? NaN);
  const startBefore = startOf();
  let maxMounted = mountedRows();
  for (let step = 0; step < 48; step += 1) {
    const s = scrollerEl();
    if (!s) break;
    s.scrollTop = Math.max(0, s.scrollTop - s.clientHeight * 0.9);
    s.dispatchEvent(new WheelEvent("wheel", { deltaY: -240, bubbles: true, cancelable: true }));
    s.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settle(2);
    maxMounted = Math.max(maxMounted, mountedRows());
    if (errors.length > 0 || s.scrollTop <= 0) break;
  }
  await settle(8);
  maxMounted = Math.max(maxMounted, mountedRows());
  const upwardStart = startOf();
  // Restore the reader to the tail through the same scroll path, so later
  // phases start from the live tail they assume. Frame-paced steps may need
  // more than a couple of frames to land the bottom slice whole.
  const restoreStart = performance.now();
  while (!tailRow() && performance.now() - restoreStart < 5_000) {
    const s = scrollerEl();
    if (!s) break;
    s.scrollTop = s.scrollHeight;
    s.dispatchEvent(new Event("scroll", { bubbles: true }));
    await settle(3);
    maxMounted = Math.max(maxMounted, mountedRows());
  }
  await settle(4);
  maxMounted = Math.max(maxMounted, mountedRows());
  // Settled means `ready`, not merely quiescent for a few frames: wait
  // (bounded) for the slice to finish travelling, then prove it is idle by
  // sampling panel mutations over a further fixed frame window. Any
  // successor step still owed after settling would mutate the panel here.
  const hydrationStateOf = () => listEl()?.getAttribute("data-hydration-state") ?? null;
  const readyDeadline = performance.now() + 5_000;
  while (hydrationStateOf() !== "ready" && performance.now() < readyDeadline && errors.length === 0) {
    await settle(1);
    maxMounted = Math.max(maxMounted, mountedRows());
  }
  const hydrationStateAtSettle = hydrationStateOf();
  const mutationsAtSettle = panelMutations;
  await settle(8);
  maxMounted = Math.max(maxMounted, mountedRows());
  const hydrationState = hydrationStateOf();
  const settleMutationsDelta = panelMutations - mutationsAtSettle;
  if (hydrationStateAtSettle !== "ready" || hydrationState !== "ready") {
    failures.push(`wheel-up drive did not settle ready (${hydrationStateAtSettle} -> ${hydrationState})`);
  }
  if (settleMutationsDelta !== 0) {
    failures.push(`wheel-up drive panel mutated ${settleMutationsDelta} times after settling over 8 frames`);
  }
  return { startBefore, startAfter: upwardStart, restoredStart: startOf(), restored: !!tailRow(), maxMounted, scrollTopEnd: scrollerEl()?.scrollTop ?? null, errors: errors.length, hydrationState, settleMutationsDelta };
}

function panelGeometry() {
  const s = scrollerEl();
  return {
    windowInnerHeight: window.innerHeight,
    clientHeight: s?.clientHeight ?? 0,
    scrollHeight: s?.scrollHeight ?? 0,
    overflowY: s ? getComputedStyle(s).overflowY : null,
  };
}

// ---------- events ----------
let tick = 0;
function send(event: unknown) {
  tick += 1;
  useAppStore.getState().handleAgentEvent({ sessionId: SESSION, turnId: "turn-panel", ts: AT_MS + tick, event } as never);
}
const sendDelta = (id: string, parent: string, text: string) =>
  send({
    type: "message_update",
    stream: "delta",
    deltaText: text,
    message: { id, role: "assistant", content: "", createdAt: AT, status: "streaming", parentToolCallId: parent },
  });


// ---------- keyboard latency samples (page clock) ----------
// The launcher stamps `issuedAt` (its own clock) when it calls
// sendInputEvent, then asks for this probe's sample by seq. On the page
// clock we record: keydown-capture time (keydownSeenAt, closest page-side
// proxy for "the key reached the page"), the first rAF callback time at
// which the expected editor text is present (visibleAt), and the next rAF
// after that (nextFrameAt). The launcher reports all three origins so the
// issued->visible number is never silently just page-side.
type KeySample = {
  seq: number;
  phase: string;
  char: string;
  expectedText: string;
  issuedAtMainMs: number | null;
  keydownSeenAt: number | null;
  visibleAt: number | null;
  nextFrameAt: number | null;
  draftAtVisible: string | null;
  editorFocused: boolean | null;
  /** Interleaved-phase evidence for this key (counts only; see runKeyboardPhase). */
  interleaved?: {
    ownSent: number;
    siblingSent: number;
    toolPairsSent: number;
    ownBetweenKeydownAndVisible: number;
    siblingBetweenKeydownAndVisible: number;
    toolPairsBetweenKeydownAndVisible: number;
    ownBetweenKeydownAndNextFrame: number;
    siblingBetweenKeydownAndNextFrame: number;
    toolPairsBetweenKeydownAndNextFrame: number;
  };
};
const keySamples = new Map<number, KeySample>();
const pendingKeySamples: KeySample[] = [];
document.addEventListener(
  "keydown",
  (event) => {
    const sample = pendingKeySamples.shift();
    if (!sample) return;
    sample.keydownSeenAt = event.timeStamp;
    const editor = composerEditorEl();
    sample.editorFocused = editor ? document.activeElement === editor || editor.contains(document.activeElement) : false;
    // rAF callback arg is the frame's start time, which can precede a
    // keydown delivered mid-frame; stamp with the callback execution time
    // (performance.now()) so visible >= keydown is a real invariant.
    const poll = () => {
      const now = performance.now();
      const el = composerEditorEl();
      const text = el ? readEditorValue(el) : "";
      if (text.includes(sample.expectedText)) {
        sample.visibleAt = now;
        sample.draftAtVisible = text;
        requestAnimationFrame(() => { sample.nextFrameAt = performance.now(); });
        return;
      }
      if (now - (sample.keydownSeenAt ?? now) < 5_000) requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  },
  true,
);
/** Register the next expected keystroke before the launcher dispatches it. */
function armKeySample(sample: KeySample) {
  keySamples.set(sample.seq, sample);
  pendingKeySamples.push(sample);
}
/**
 * Deterministic background for a keyboard phase; returns applied counts.
 * The envelopes carry no agent/session linkage: they land on the main
 * transcript. `suffix` lets the interleaved phase mint a unique call id per
 * scheduler step for the same key without changing the default call sites.
 */
function sendToolPair(seq: number, suffix = "") {
  const callId = `panel-tool-${seq}${suffix}`;
  send({ type: "tool_start", toolCallId: callId, toolName: "Read", args: { path: `fixture-${seq}${suffix}.txt` } });
  send({ type: "tool_end", toolCallId: callId, result: { content: `fixture ${seq}${suffix}` } });
  return { toolStarts: 1, toolEnds: 1, callId };
}
type KeyPhase = "idle" | "own-stream" | "sibling-stream" | "tool-intensive" | "interleaved-during-input";
const KEY_PHASE_CHARS: Record<KeyPhase, string> = {
  idle: "abcdefghijklmnopqrst",
  "own-stream": "ABCDEFGHIJabcdefghij",
  "sibling-stream": "KLMNOPQRSTklmnopqrst",
  "tool-intensive": "uvwxyzUVWXYZ01234567",
  "interleaved-during-input": "1234567890ABCDEFGHIJ",
};
/** Bounded per-key scheduler caps for the interleaved phase (no unbounded wait). */
const INTERLEAVE_MAX_STEPS_PER_KEY = 120;
const INTERLEAVE_MAX_MS_PER_KEY = 2_000;
let keySeq = 0;
async function runKeyboardPhase(phase: string) {
  const kind = phase as KeyPhase;
  if (!KEY_PHASE_CHARS[kind]) throw new Error(`unknown keyboard phase: ${phase}`);
  await ensureConfig(true);
  const chars = KEY_PHASE_CHARS[kind];
  const failuresBefore = failures.length;
  const commitsBefore = messageCommits;
  const mutationsBefore = panelMutations;
  const readsBefore = reads.length;
  const editor = composerEditorEl();
  if (!editor) throw new Error("composer editor not mounted for keyboard phase");
  editor.focus();
  await settle(2);
  // Clear any prior draft deterministically so expected text is exact.
  flushSync(() => composerController?.applyEditorDraft("", [], 0, true));
  await settle(2);
  const samples: KeySample[] = [];
  let toolStarts = 0;
  let toolEnds = 0;
  let backgroundSent = 0;
  // Interleaved-phase counters/evidence (own + sibling are the two active
  // agents; tool pairs are main-transcript events with no agent linkage).
  const interleaved = kind === "interleaved-during-input";
  let interleavedOwnSent = 0;
  let interleavedSiblingSent = 0;
  let interleavedToolPairsSent = 0;
  let lastOwnToken: string | null = null;
  let lastSiblingToken: string | null = null;
  const interleavedToolCallIds: string[] = [];
  for (const ch of chars) {
    // Background load is applied BEFORE the key is armed/dispatched, so the
    // keyboard sample measures rendering under that load, not send time.
    if (kind === "own-stream") {
      for (let w = 0; w < 3; w += 1, backgroundSent += 1) sendDelta("sel-live", SEL_CALL, ` kbown${backgroundSent}`);
    } else if (kind === "sibling-stream") {
      for (let w = 0; w < 3; w += 1, backgroundSent += 1) sendDelta("sib-live", SIB_CALL, ` kbsib${backgroundSent}`);
    } else if (kind === "tool-intensive") {
      const pair = sendToolPair(keySeq);
      toolStarts += pair.toolStarts;
      toolEnds += pair.toolEnds;
      backgroundSent += 1;
    }
    const seq = keySeq++;
    // Expected visible text is the single typed char: unique per phase
    // (chars are distinct within a phase), and the draft is cleared first.
    const sample: KeySample = {
      seq, phase: kind, char: ch, expectedText: ch,
      issuedAtMainMs: null, keydownSeenAt: null, visibleAt: null, nextFrameAt: null,
      draftAtVisible: null, editorFocused: null,
    };
    samples.push(sample);
    armKeySample(sample);
    // Ask the launcher (via console) to dispatch ONE real key now.
    console.log(KEY_PHASE_PREFIX + JSON.stringify({ phase: kind, seq, char: ch }));
    // Interleaved phase: a bounded scheduler keeps sending one own delta, one
    // sibling delta, and one main-transcript tool pair per actual frame while
    // this key's measured window is open. It starts AFTER the dispatch request
    // (background is not pre-sent for this phase) and stops on cancellation,
    // on the next frame after visible, or at the step/time caps — never an
    // unbounded wait. Sends are timestamped on the page clock so evidence can
    // be classified against keydown/visible/nextFrame after the key settles.
    let cancelInterleave = false;
    const interleaveLog: Array<{ kind: "own" | "sibling" | "tool"; at: number }> = [];
    if (interleaved) {
      void (async () => {
        const schedStart = performance.now();
        let step = 0;
        while (
          !cancelInterleave &&
          step < INTERLEAVE_MAX_STEPS_PER_KEY &&
          performance.now() - schedStart < INTERLEAVE_MAX_MS_PER_KEY
        ) {
          const ownToken = `mixown${interleavedOwnSent}`;
          interleaveLog.push({ kind: "own", at: performance.now() });
          sendDelta("sel-live", SEL_CALL, ` ${ownToken}`);
          interleavedOwnSent += 1;
          backgroundSent += 1;
          lastOwnToken = ownToken;
          const siblingToken = `mixsib${interleavedSiblingSent}`;
          interleaveLog.push({ kind: "sibling", at: performance.now() });
          sendDelta("sib-live", SIB_CALL, ` ${siblingToken}`);
          interleavedSiblingSent += 1;
          backgroundSent += 1;
          lastSiblingToken = siblingToken;
          interleaveLog.push({ kind: "tool", at: performance.now() });
          const pair = sendToolPair(seq, `-s${step}`);
          toolStarts += pair.toolStarts;
          toolEnds += pair.toolEnds;
          interleavedToolPairsSent += 1;
          backgroundSent += 1;
          interleavedToolCallIds.push(pair.callId);
          step += 1;
          await frame();
          if (sample.nextFrameAt != null) break;
        }
      })();
    }
    // Date.now is frozen by the fixture; the wait clock is performance.now.
    const waitStart = performance.now();
    while (sample.visibleAt == null && performance.now() - waitStart < 5_000) await frame();
    if (sample.visibleAt != null) await Promise.resolve();
    // Give nextFrameAt a chance to land (one more frame). For the interleaved
    // phase the scheduler keeps stepping through these frames, so sends land
    // between visible and the next frame as well as before it.
    await settle(2);
    if (interleaved) {
      // Cancellation is observed at the top of the scheduler loop after its
      // current frame; settle(2) lets that frame fire deterministically. No
      // send can occur after the flag is set except a batch already inside
      // the iteration that observed it false, which completes before awaiting.
      cancelInterleave = true;
      await settle(2);
      const betweenVisible = (entry: (typeof interleaveLog)[number]) =>
        sample.keydownSeenAt != null && entry.at >= sample.keydownSeenAt && (sample.visibleAt == null || entry.at <= sample.visibleAt);
      const betweenNext = (entry: (typeof interleaveLog)[number]) =>
        sample.keydownSeenAt != null && entry.at >= sample.keydownSeenAt && (sample.nextFrameAt == null || entry.at <= sample.nextFrameAt);
      const count = (list: typeof interleaveLog, pred: (e: (typeof interleaveLog)[number]) => boolean, entryKind: "own" | "sibling" | "tool") =>
        list.filter((e) => e.kind === entryKind && pred(e)).length;
      sample.interleaved = {
        ownSent: count(interleaveLog, () => true, "own"),
        siblingSent: count(interleaveLog, () => true, "sibling"),
        toolPairsSent: count(interleaveLog, () => true, "tool"),
        ownBetweenKeydownAndVisible: count(interleaveLog, betweenVisible, "own"),
        siblingBetweenKeydownAndVisible: count(interleaveLog, betweenVisible, "sibling"),
        toolPairsBetweenKeydownAndVisible: count(interleaveLog, betweenVisible, "tool"),
        ownBetweenKeydownAndNextFrame: count(interleaveLog, betweenNext, "own"),
        siblingBetweenKeydownAndNextFrame: count(interleaveLog, betweenNext, "sibling"),
        toolPairsBetweenKeydownAndNextFrame: count(interleaveLog, betweenNext, "tool"),
      };
    }
  }
  const storedSelf = useAppStore.getState().messages.find((m) => m.id === "sel-live");
  const toolApplied = kind !== "tool-intensive" || toolStarts === 0 || [...useAppStore.getState().messages].some((m) => String(m.id).startsWith("panel-tool-"));
  if (!toolApplied) failures.push(`${kind}: tool_start/tool_end events were not applied to the store`);
  // Interleaved correctness (timing/commit counts stay observational): both
  // live rows carry their interleaved tokens, every sent tool pair is
  // balanced and materialized in the store, and no extra scoped read occurs.
  const storedSibling = useAppStore.getState().messages.find((m) => m.id === "sib-live");
  const interleavedToolAppliedCount = interleaved
    ? useAppStore.getState().messages.filter((m) => interleavedToolCallIds.includes(String(m.id))).length
    : null;
  const ownLiveHasInterleaved = interleaved && lastOwnToken != null ? Boolean(storedSelf?.content.includes(lastOwnToken)) : null;
  const siblingLiveHasInterleaved = interleaved && lastSiblingToken != null ? Boolean(storedSibling?.content.includes(lastSiblingToken)) : null;
  const tailHasOwnInterleaved = interleaved && lastOwnToken != null ? Boolean(tailRow()?.textContent.includes(lastOwnToken)) : null;
  const interleavedBetweenNextFrame = interleaved
    ? {
        own: samples.reduce((s, x) => s + (x.interleaved?.ownBetweenKeydownAndNextFrame ?? 0), 0),
        sibling: samples.reduce((s, x) => s + (x.interleaved?.siblingBetweenKeydownAndNextFrame ?? 0), 0),
        toolPairs: samples.reduce((s, x) => s + (x.interleaved?.toolPairsBetweenKeydownAndNextFrame ?? 0), 0),
      }
    : null;
  const interleavedBetweenVisible = interleaved
    ? {
        own: samples.reduce((s, x) => s + (x.interleaved?.ownBetweenKeydownAndVisible ?? 0), 0),
        sibling: samples.reduce((s, x) => s + (x.interleaved?.siblingBetweenKeydownAndVisible ?? 0), 0),
        toolPairs: samples.reduce((s, x) => s + (x.interleaved?.toolPairsBetweenKeydownAndVisible ?? 0), 0),
      }
    : null;
  if (interleaved) {
    if (!ownLiveHasInterleaved) failures.push(`${kind}: selected live row lacks interleaved token ${lastOwnToken}`);
    if (!siblingLiveHasInterleaved) failures.push(`${kind}: sibling live row lacks interleaved token ${lastSiblingToken}`);
    if (!tailHasOwnInterleaved) failures.push(`${kind}: panel tail row lacks interleaved token ${lastOwnToken}`);
    if (!(interleavedOwnSent > 0 && interleavedSiblingSent > 0 && interleavedToolPairsSent > 0)) {
      failures.push(`${kind}: scheduler sent nothing (own=${interleavedOwnSent} sibling=${interleavedSiblingSent} toolPairs=${interleavedToolPairsSent})`);
    }
    if (!(toolStarts === toolEnds && toolStarts === interleavedToolPairsSent)) {
      failures.push(`${kind}: tool pairs unbalanced (starts=${toolStarts} ends=${toolEnds} pairsSent=${interleavedToolPairsSent})`);
    }
    if (interleavedToolAppliedCount !== interleavedToolPairsSent) {
      failures.push(`${kind}: applied tool messages ${interleavedToolAppliedCount} != sent pairs ${interleavedToolPairsSent}`);
    }
    if (reads.length !== readsBefore) failures.push(`${kind}: interleaved stream caused extra scoped reads (${reads.length - readsBefore})`);
  }
  return {
    phase: kind,
    chars,
    samples: samples.map((s) => ({ ...s })),
    backgroundSent,
    toolStarts,
    toolEnds,
    commitsDelta: messageCommits - commitsBefore,
    panelMutationsDelta: panelMutations - mutationsBefore,
    readsDelta: reads.length - readsBefore,
    panelOpen: panelOpenNow === true,
    finalDraft: readEditorValue(composerEditorEl()!),
    finalDraftMatchesChars: readEditorValue(composerEditorEl()!) === chars,
    keydownToVisible: percentileStats(samples.filter((s) => s.keydownSeenAt != null && s.visibleAt != null).map((s) => s.visibleAt! - s.keydownSeenAt!)),
    visibleToNextFrame: percentileStats(samples.filter((s) => s.visibleAt != null && s.nextFrameAt != null).map((s) => s.nextFrameAt! - s.visibleAt!)),
    selfLiveHasBackground: kind === "own-stream" ? Boolean(storedSelf?.content.includes("kbown")) : null,
    // Interleaved-phase evidence (null for other phases). `commitsDelta`
    // above and all timings remain observational, never gated.
    interleavedOwnSent: interleaved ? interleavedOwnSent : null,
    interleavedSiblingSent: interleaved ? interleavedSiblingSent : null,
    interleavedToolPairsSent: interleaved ? interleavedToolPairsSent : null,
    interleavedToolAppliedCount,
    interleavedToolCallIds: interleaved ? interleavedToolCallIds : null,
    interleavedBetweenKeydownAndVisible: interleavedBetweenVisible,
    interleavedBetweenKeydownAndNextFrame: interleavedBetweenNextFrame,
    ownLiveHasInterleaved,
    siblingLiveHasInterleaved,
    tailHasOwnInterleaved,
    toolAttribution: interleaved
      ? "main-transcript tool_start/tool_end events interleaved beside the two active agents; sendToolPair carries no agent/session linkage, so the pairs are not attributed to either agent"
      : null,
    failures: failures.slice(failuresBefore),
    errors: errors.map(String),
  };
}
// ---------- lifecycle ----------
let mainRoot: Root | null = null;
let panelRoot: Root | null = null;
let panelOpenNow: boolean | null = null;
let seeded = false;
const realDateNow = Date.now;
const apiOriginals = {
  getSession: api.getSession,
  listSessions: api.listSessions,
  pendingPlans: api.pendingPlans,
  listQueuedPrompts: api.listQueuedPrompts,
  composerCommands: api.composerCommands,
};

function seedStore() {
  flushSync(() =>
    useAppStore.setState({
      activeSessionId: SESSION,
      sessions: [
        {
          id: SESSION,
          title: "Panel perf probe",
          mode: "agent",
          source: "local",
          permissionMode: "ask",
          thinkingLevel: "off",
          providerId: "fixture",
          modelId: "fixture",
          createdAt: AT,
          updatedAt: AT,
          messageCount: BACKGROUND + 6,
        },
      ],
      messages: makeMessages(),
      isRunning: true,
      runningSessions: { [SESSION]: true },
      workPanelWidth: 360,
      workPanelTabs: [],
      activeWorkPanelTabId: null,
      workPanelOpen: false,
    } as never),
  );
}

/**
 * Wait until the scoped page is loaded and the live tail is mounted, then
 * until the mounted-row count stops changing. Deliberately does NOT wait for
 * every loaded row to mount: under a row window the mounted slice is a small
 * tail run while `loaded` stays the full page.
 */
async function awaitPanelReady() {
  const started = performance.now();
  let stable = 0;
  let lastCount = -1;
  while (performance.now() - started < 20_000) {
    const loaded = loadedAttr();
    const count = mountedRows();
    const ready =
      listEl() != null &&
      tailRow() != null &&
      count > 0 &&
      (loaded == null || loaded >= EXPECTED_LOADED_MIN);
    stable = ready && count === lastCount ? stable + 1 : 0;
    lastCount = count;
    if (stable >= 3) return;
    await frame();
  }
  throw new Error(
    `panel never became ready: loadedAttr=${loadedAttr()} mountedRows=${mountedRows()} tailPresent=${tailRow() != null}`,
  );
}

async function ensureConfig(open: boolean) {
  if (!seeded) {
    await i18n.init({ lng: "en", resources: { en: { translation: en } } });
    Date.now = () => AT_MS;
    api.getSession = async (_id: string, options?: { historyScope?: { kind: string; id?: string } }) => {
      if (options?.historyScope?.kind === "delegation") {
        reads.push(options);
        return { session: scopedDetail() };
      }
      return { session: null };
    };
    api.listSessions = async () => ({ sessions: [] });
    api.pendingPlans = async () => ({ plans: [], state: "inactive" });
    api.listQueuedPrompts = async () => ({ entries: [] });
    api.composerCommands = async () => ({ commands: [] });
    seedStore();
    mainRoot = createRoot(mainHost, { onUncaughtError: (e) => errors.push(e) });
    flushSync(
      () =>
        mainRoot!.render(
          <I18nextProvider i18n={i18n}>
            <Surface />
          </I18nextProvider>,
        ),
    );
    await settle(4);
    composerRoot = createRoot(composerHost, { onUncaughtError: (e) => errors.push(e) });
    flushSync(() => composerRoot!.render(<I18nextProvider i18n={i18n}><ComposerSurface /></I18nextProvider>));
    await settle(3);
    if (!composerEditorEl()) failures.push("composer editor not mounted after seed");
    seeded = true;
    if (!document.querySelector(".subagent-dock")) failures.push("dock not mounted after seed");
  }
  if (panelOpenNow === open) return;
  if (open) {
    reads.length = 0;
    const st = useAppStore.getState() as any;
    flushSync(() => {
      st.openSubagentTab(SEL_DELEGATION, "Selected chain");
    });
    panelRoot = createRoot(panelSlot, { onUncaughtError: (e) => errors.push(e) });
    flushSync(
      () =>
        panelRoot!.render(
          <I18nextProvider i18n={i18n}>
            <WorkPanel containerWidth={SHELL_WIDTH} sidebarWidth={0} sidebarCollapsed maximized={false} />
          </I18nextProvider>,
        ),
    );
    await awaitPanelReady();
    await settle(2);
    if (reads.length !== 1) failures.push(`panel open: expected 1 scoped read, got ${reads.length}`);
  } else if (panelRoot) {
    flushSync(() => panelRoot!.unmount());
    panelRoot = null;
    panelSlot.replaceChildren();
    flushSync(() => {
      const st = useAppStore.getState() as any;
      const ids = (st.workPanelTabs as Array<{ id: string }>).map((tab: { id: string }) => tab.id);
      if (ids.length) st.closeWorkPanelTabs(ids);
    });
    await settle(2);
  }
  panelOpenNow = open;
}

// ---------- scenarios ----------
// 0 closed own · 1 closed sibling · 2 open own (first) · 3 open own (steady
// repeat) · 4 open sibling. The launcher samples the real DOM after each run.
const STREAMS = [
  { label: "closed-own", open: false, id: "sel-live", parent: SEL_CALL, token: "own" },
  { label: "closed-sibling", open: false, id: "sib-live", parent: SIB_CALL, token: "sib" },
  { label: "open-own-first", open: true, id: "sel-live", parent: SEL_CALL, token: "own" },
  { label: "open-own-steady", open: true, id: "sel-live", parent: SEL_CALL, token: "own" },
  { label: "open-sibling", open: true, id: "sib-live", parent: SIB_CALL, token: "sib" },
] as const;

async function runStream(spec: (typeof STREAMS)[number]) {
  await ensureConfig(spec.open);
  const failuresBefore = failures.length;
  const commitsBefore = messageCommits;
  const mutationsBefore = panelMutations;
  const readsBefore = reads.length;
  const gaps: number[] = [];
  let last = performance.now();
  let stopped = false;
  const loop = (t: number) => {
    gaps.push(t - last);
    last = t;
    if (!stopped) requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  const latencies: number[] = [];
  let sent = 0;
  let committed = messageCommits;
  for (let f = 0; f < DELTA_FRAMES; f += 1) {
    const frameStart = performance.now();
    for (let w = 0; w < 3; w += 1, sent += 1) sendDelta(spec.id, spec.parent, ` ${spec.token}${sent}`);
    for (let a = 0; a < 12 && messageCommits === committed; a += 1) await frame();
    latencies.push(performance.now() - frameStart);
    committed = messageCommits;
  }
  await settle(3);
  stopped = true;

  const expectToken = `${spec.token}${sent - 1}`;
  const stored = useAppStore.getState().messages.find((m) => m.id === spec.id);
  if (!stored?.content.includes(expectToken)) failures.push(`${spec.label}: store missing ${expectToken}`);
  let tailTextOk: boolean | null = null;
  if (spec.open && spec.id === "sel-live") {
    tailTextOk = tailRow()?.textContent.includes(expectToken) ?? false;
    if (!tailTextOk) failures.push(`${spec.label}: panel tail row missing ${expectToken}`);
  }
  let wheelDrive: unknown = null;
  if (spec.label === "open-own-steady") {
    wheelDrive = await driveWheelUpThroughPanel();
    const wd = wheelDrive as { startBefore: number; startAfter: number; restored: boolean; maxMounted: number };
    if (!wd.restored) failures.push(`${spec.label}: wheel-up drive did not restore the live tail`);
    if (!(wd.startAfter < wd.startBefore)) failures.push(`${spec.label}: wheel-up drive did not travel the window upward (${wd.startBefore} -> ${wd.startAfter})`);
    if (wd.maxMounted > 200) failures.push(`${spec.label}: wheel-up drive mounted ${wd.maxMounted} rows, over the 200 cap`);
  }
  return {
    label: spec.label,
    kind: spec.id === "sel-live" ? "own" : "sibling",
    panelOpen: spec.open,
    frame: frameSummary(latencies, gaps),
    commits: messageCommits - commitsBefore,
    panelMutations: panelMutations - mutationsBefore,
    readsDelta: reads.length - readsBefore,
    tailTextOk,
    tailReadable: spec.open ? await ensureTailReadable() : null,
    geometry: panelGeometry(),
    wheelDrive,
    loadedRowsAttr: loadedAttr(),
    mountedRowsInProbe: mountedRows(),
    failures: failures.slice(failuresBefore),
    errors: errors.map(String),
  };
}

globalThis.transcriptEventPanelProbe = {
  runScenario: (index: number) => runStream(STREAMS[index]!),
  runKeyboardPhase: (phase: string) => runKeyboardPhase(phase),
  keyboardSample: (seq: number) => {
    const s = keySamples.get(seq);
    return s ? { visibleAt: s.visibleAt, nextFrameAt: s.nextFrameAt, draftAtVisible: s.draftAtVisible } : { visibleAt: null, nextFrameAt: null, draftAtVisible: null };
  },
  teardown: async () => {
    if (panelRoot) flushSync(() => panelRoot!.unmount());
    if (composerRoot) flushSync(() => composerRoot!.unmount());
    composerRoot = null;
    composerHost.replaceChildren();
    panelRoot = null;
    if (mainRoot) flushSync(() => mainRoot!.unmount());
    mainRoot = null;
    panelSlot.replaceChildren();
    Date.now = realDateNow;
    Object.assign(api, apiOriginals);
    await settle(2);
    return { ok: failures.length === 0 && errors.length === 0, failures, errors: errors.map(String), pageRows: PAGE_ROWS };
  },
};
