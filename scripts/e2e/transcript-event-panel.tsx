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
 * sibling stream must not touch the panel. Timings/CDP are reported by the
 * launcher for comparison only.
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
import { AT, AT_MS } from "./transcript-event-fixture";

declare const __PAGE_ROWS__: number;
declare global {
  var transcriptEventPanelProbe: {
    runScenario: (index: number) => Promise<unknown>;
    teardown: () => Promise<unknown>;
  };
}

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
      msg(`child-sel-${i}`, "assistant", `Selected row ${i}: ` + "synthetic chain content. ".repeat(2), {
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
    loadedRowsAttr: loadedAttr(),
    mountedRowsInProbe: mountedRows(),
    failures: failures.slice(failuresBefore),
    errors: errors.map(String),
  };
}

globalThis.transcriptEventPanelProbe = {
  runScenario: (index: number) => runStream(STREAMS[index]!),
  teardown: async () => {
    if (panelRoot) flushSync(() => panelRoot!.unmount());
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
