/**
 * Capture-rig fixtures for the screenshot suite (electron/main, driven by
 * `PI_DESKTOP_CAPTURE=1`), plus the read-only working-set scalar reader.
 * This module ships in the bundle behind the lazy gate in
 * `renderer-api.ts`: it is evaluated only when a rig method is first
 * called while its flag is set by the trusted test main world
 * (`window.__PI_CAPTURE__` for fixtures, `window.__PI_WORKING_SET__`
 * for the scalars), and stays inert until then. The flags are a
 * runtime opt-in for that trusted harness, not a build/environment
 * gate, and not a boundary against code already running in this main
 * world — the same trust the existing capture API assumes. Fixture
 * methods additionally require `__PI_CAPTURE__`, so loading the rig
 * for the scalar reader alone never enables them.
 *
 * Every method still checks `__PI_CAPTURE__` itself because several seed
 * fixtures are destructive (they replace transcript, sessions, or
 * monkey-patch `api.*` list calls) and must never run from a stray call.
 */
import type {
  McpServerRecord,
  McpServerStatus,
  PluginSummary,
  PluginTheme,
  ProjectRecord,
  UserSkillRecord,
  AgentDefinition,
} from "@pi-desktop/shared";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAppStore, sessionTranscriptCacheScalars } from "../stores/app-store";
import { readRendererWorkingSet, type RendererWorkingSet } from "./working-set";
import { api } from "../lib/api";
import { browserPluginTab, toolWorkPanelTab } from "../lib/work-panel-tabs";
import { ToolRow } from "../features/chat/transcript/ToolRow";
import { TranscriptDisclosureProvider } from "../features/chat/transcript/disclosure";
import { SlotSessionProvider } from "../plugins/renderer-slots/use-slots";
import { SubagentTitleProvider } from "../lib/subagent-title-provider";
import { SubagentChainKeyProvider } from "../lib/subagent-chain-provider";
import { SubagentChainMetricsProvider } from "../lib/subagent-metrics-provider";
import { buildTranscriptEntries } from "../lib/assistant-turns";

export type CaptureRigMethods = {
  openWorkPanelArtifact: (
    kind: "review" | "browser" | "file",
    resource?: string,
  ) => void;
  collapseWorkPanel: () => void;
  openWorkPanel: () => void;
  openNewWorkPanelTab: () => void;
  setWorkPanelWidth: (width: number) => void;
  seedTranscript: (count?: number) => void;
  seedReviewChanges: (count?: number) => void;
  seedRunRows: (count?: number) => void;
  seedDelegationRows: (count?: number) => void;
  seedChildRunFactsRows: (count?: number) => void;
  seedPlugins: (count?: number) => void;
  seedExtensions: (count?: number) => void;
  seedPluginThemes: (count?: number) => void;
  seedNotifications: (count?: number) => void;
  seedSidebarStatuses: () => {
    selected: string;
    running: string;
    completed: string;
    failed: string;
  } | null;
  ensureVisualFixtures: () => Promise<void>;
  getRendererWorkingSet: (
    expectedSessionId?: string,
  ) => RendererWorkingSet | null;
};

export type CaptureRig = CaptureRigMethods & {
  /** Restores every store action and `api.*` call the fixtures replaced. */
  dispose: () => void;
};

export function installCaptureRig(): CaptureRig {
  const originalRefreshNotifications =
    useAppStore.getState().refreshNotifications;
  const originalListPluginServices = api.listPluginServices;
  const originalMarketSearch = api.marketSearch;
  const originalMarketDetail = api.marketGetDetail;
  const originalListMcpServers = api.listMcpServers;
  const originalListUserSkills = api.listUserSkills;
  const originalAgentCatalog = api.agentCatalog;
  const originalListAgents = api.listAgents;
  const originalListProjects = api.listProjects;
  const originalGetSession = api.getSession;
  // The child-run-facts capture subtree and its teardown, owned by
  // `seedChildRunFactsRows` below: the scene unmounts it before any later
  // capture scene runs, and `dispose` unmounts whatever frame is left.
  let factsHost: HTMLElement | null = null;
  let factsRoot: Root | null = null;
  const unmountChildRunFacts = () => {
    factsRoot?.unmount();
    factsRoot = null;
    factsHost?.remove();
    factsHost = null;
  };
  const methods: CaptureRigMethods = {
    openWorkPanelArtifact: (
      kind: "review" | "browser" | "file",
      resource?: string,
    ) => {
      if (!window.__PI_CAPTURE__) return;
      if (kind === "file" && resource) {
        useAppStore.getState().openFileInWorkPanel(resource);
        return;
      }
      if (kind === "browser") {
        useAppStore.getState().openWorkPanelTab(browserPluginTab(resource));
        return;
      }
      if (kind === "review") {
        useAppStore.getState().openWorkPanelTab(toolWorkPanelTab("review"));
      }
    },
    collapseWorkPanel: () => {
      if (!window.__PI_CAPTURE__) return;
      useAppStore.getState().collapseWorkPanel();
    },
    /**
     * Reveals the panel with whatever tabs the session already has — none, in
     * the capture suite, which is the point: this is how the no-resource
     * empty body is photographed. Production reaches it via `Cmd/Ctrl+J`.
     */
    openWorkPanel: () => {
      if (!window.__PI_CAPTURE__) return;
      useAppStore.getState().openWorkPanel();
    },
    openNewWorkPanelTab: () => {
      if (!window.__PI_CAPTURE__) return;
      useAppStore.getState().openNewWorkPanelTab();
    },
    setWorkPanelWidth: (width) => {
      if (!window.__PI_CAPTURE__) return;
      useAppStore.getState().setWorkPanelWidth(width);
    },
    seedTranscript: (count = 12) => {
      // Capture-only transcript fixture (conversation minimap scenes);
      // count 0 restores the empty transcript for later scenes.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ messages: [] });
        return;
      }
      const base = Date.parse("2026-07-20T09:00:00Z");
      const samples: [role: "user" | "assistant", content: string][] = [
        ["user", "帮我配置一下这个项目并启动"],
        [
          "assistant",
          "好的。先安装依赖并生成本地配置：\n\n1. `pnpm install`\n2. 复制 `.env.example` 为 `.env`\n3. `pnpm dev` 启动开发服务\n\n启动后默认监听 5173 端口。",
        ],
        ["user", "启动报错了，说找不到 host 二进制"],
        [
          "assistant",
          "这是因为 Rust 侧还没编译。运行 `cargo build -p pi-desktop-host-core`，产物会出现在 `target/debug/` 下，Electron 主进程会自动拾取。",
        ],
        ["user", "编译通过了，界面也起来了"],
        [
          "assistant",
          "很好。接下来可以在设置里添加模型提供方并保存 API 密钥，然后打开一个项目文件夹就能开始对话了。",
        ],
        ["user", "顺便把侧边栏最近会话按项目分组"],
        [
          "assistant",
          "已按项目路径分组：每组显示项目名与最近活动时间，未关联项目的会话归入“临时会话”。分组逻辑在 `sidebar-session-groups.ts`。",
        ],
        ["user", "分组标题的字号再小一点"],
        [
          "assistant",
          "已把分组标题从 `--text-sm` 调整为 `--text-2xs`，同时收紧了上下间距，现在与 PI-Desktop 的密度一致。",
        ],
        ["user", "最后跑一遍检查"],
        [
          "assistant",
          "`pnpm typecheck` 与样式令牌检查均通过，无回归。",
        ],
      ];
      const messages = Array.from(
        { length: Math.min(count, samples.length) },
        (_, i) => ({
          id: `capture-msg-${i}`,
          role: samples[i][0],
          content: samples[i][1],
          createdAt: new Date(base + i * 60_000).toISOString(),
          status: "complete" as const,
        }),
      );
      useAppStore.setState({ messages });
    },
    seedReviewChanges: (count = 4) => {
      // Capture-only review fixture (inline change rows + Review tab scenes).
      // The Review tab reads the session transcript, so the fixture is a set
      // of successful workspace Write/Edit tool messages carrying
      // `details.review`; count 0 restores the empty transcript.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ messages: [] });
        return;
      }
      const base = Date.parse("2026-08-14T09:00:00Z");
      const samples = [
        {
          tool: "Edit",
          path: "apps/desktop/src/components/workpanel/ReviewTab.tsx",
          operation: "edit",
          status: "modified",
          state: "active",
          additions: 4,
          deletions: 6,
          hunks: [
            {
              header: "@@ -25,9 +25,7 @@",
              lines: [
                { type: "context", text: '    <div className="review-toolbar">' },
                { type: "del", text: '      <span className="review-toolbar-icon">' },
                { type: "del", text: "        <IconDiff size={14} />" },
                { type: "del", text: "      </span>" },
                { type: "add", text: '      <span className="review-summary">' },
              ],
            },
          ],
        },
        {
          tool: "Write",
          path: "apps/desktop/src/lib/review-row-metrics.ts",
          operation: "write",
          status: "added",
          state: "active",
          additions: 12,
          deletions: 0,
          hunks: [
            {
              header: "@@ -0,0 +1,12 @@",
              lines: [
                { type: "add", text: "export const REVIEW_ROW_HEIGHT = 24;" },
                { type: "add", text: "export const REVIEW_MARK_WIDTH = 10;" },
              ],
            },
          ],
        },
        {
          tool: "Edit",
          path: "apps/desktop/src/styles/work-panel.css",
          operation: "edit",
          status: "deleted",
          state: "active",
          additions: 0,
          deletions: 9,
          hunks: [
            {
              header: "@@ -528,9 +528,0 @@",
              lines: [
                { type: "del", text: ".diff-file {" },
                { type: "del", text: "  border: 1px solid var(--ds-border-subtle);" },
                { type: "del", text: "}" },
              ],
            },
          ],
        },
        {
          tool: "Edit",
          path: "apps/desktop/src/styles/messages.css",
          operation: "edit",
          status: "modified",
          state: "rolledBack",
          additions: 3,
          deletions: 2,
          hunks: [
            {
              header: "@@ -269,4 +269,5 @@",
              lines: [
                { type: "context", text: ".review-change-card {" },
                { type: "del", text: "  border-radius: var(--radius-md);" },
                { type: "add", text: "  margin: 0 0 2px 24px;" },
              ],
            },
          ],
        },
      ];
      const messages = samples.slice(0, Math.min(count, samples.length)).flatMap(
        (sample, i) => [
          {
            id: `capture-review-user-${i}`,
            role: "user" as const,
            content:
              i === 0 ? "把审阅面板里每条改动的样式简化一下" : `继续第 ${i + 1} 处`,
            createdAt: new Date(base + i * 120_000).toISOString(),
            status: "complete" as const,
          },
          {
            id: `capture-review-${i}`,
            role: "tool" as const,
            content: "",
            createdAt: new Date(base + i * 120_000 + 30_000).toISOString(),
            toolName: sample.tool,
            toolStatus: "success" as const,
            toolArgs: { path: sample.path },
            toolResult: {
              details: {
                root: "workspace",
                review: {
                  version: 1,
                  snapshotId: `capture-snapshot-${i}`,
                  messageId: `capture-review-${i}`,
                  path: sample.path,
                  operation: sample.operation,
                  status: sample.status,
                  state: sample.state,
                  additions: sample.additions,
                  deletions: sample.deletions,
                  hunks: sample.hunks,
                  reversible: true,
                },
              },
            },
          },
        ],
      );
      useAppStore.setState({ messages: messages as any });
    },
    seedRunRows: (count = 3) => {
      // Capture-only run-row fixture (D226/D227 head scenes). A Bash tool
      // message per state: a command that exits 1 while its call reports
      // success — the case the head must not read as done (D227) — a success
      // with output, and one still running; count 0 restores the empty
      // transcript.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ messages: [] });
        return;
      }
      const base = Date.parse("2026-08-14T09:00:00Z");
      const samples = [
        {
          command: "pnpm test",
          status: "success" as const,
          details: {
            exitCode: 1,
            stdout: "desktop test 648 tests\n",
            stderr: "1 failing: run head keeps its caret\n",
          },
        },
        {
          command: "git log --oneline -6",
          status: "success" as const,
          details: {
            exitCode: 0,
            stdout: [
              "78cc1f3 test(desktop): photograph the panel's empty state",
              "df88040 docs(spec): record the no-resource empty state",
              "f81fb94 fix(desktop): give the work panel a real empty state",
              "6c8b2f0 feat(work-panel): toggle work panel visibility",
              "8f09cf9 refactor(desktop): flatten review change rows",
              "e408d88 fix(desktop): keep macOS in the Dock and Cmd+Tab",
            ].join("\n"),
            stderr: "",
          },
        },
        {
          command: "pnpm --filter @pi-desktop/desktop build",
          status: "running" as const,
          details: undefined,
        },
      ];
      const messages = samples.slice(0, Math.min(count, samples.length)).flatMap(
        (sample, i) => [
          {
            id: `capture-run-user-${i}`,
            role: "user" as const,
            content: i === 0 ? "跑一下测试" : `再跑 ${sample.command}`,
            createdAt: new Date(base + i * 120_000).toISOString(),
            status: "complete" as const,
          },
          {
            id: `capture-run-${i}`,
            role: "tool" as const,
            content: "",
            createdAt: new Date(base + i * 120_000 + 30_000).toISOString(),
            toolName: "Bash",
            toolStatus: sample.status,
            toolArgs: { command: sample.command },
            ...(sample.details ? { toolResult: { details: sample.details } } : {}),
          },
        ],
      );
      useAppStore.setState({ messages: messages as any });
    },
    seedDelegationRows: (count = 3) => {
      // Capture-only delegation fixture. One `Task` and a two-`Task` fan-out
      // in the same transcript, so the scene shows that a lone delegation now
      // gets the same card as a fan-out; count 0 restores the empty
      // transcript.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ messages: [] });
        return;
      }
      const base = Date.parse("2026-08-14T09:00:00Z");
      const delegation = (
        index: number,
        agent: string,
        description: string,
        status: string,
        runtimeMs: number,
      ) => ({
        id: `capture-task-${index}`,
        role: "tool" as const,
        content: "",
        createdAt: new Date(base + index * 60_000).toISOString(),
        toolName: "Task",
        toolCallId: `capture-call-${index}`,
        toolStatus: status === "running" ? "running" : "success",
        toolArgs: { agent, description, task: description },
        toolResult: {
          details: {
            delegationId: `capture-delegation-${index}`,
            status,
            // A running node ticks from `startedAt`, so a fixed fixture start
            // would render the days since the fixture date. Settled nodes take
            // their runtime from the pair.
            ...(status === "running"
              ? {}
              : {
                  startedAt: base + index * 60_000,
                  completedAt: base + index * 60_000 + runtimeMs,
                }),
            turns: 4,
            toolCalls: 9,
          },
        },
      });
      const delegateRow = (index: number, agent: string, path: string) => ({
        id: `capture-task-${index}-step`,
        role: "tool" as const,
        content: "",
        createdAt: new Date(base + index * 60_000 + 5_000).toISOString(),
        toolName: "Read",
        toolCallId: `capture-call-${index}-step`,
        toolStatus: "success" as const,
        toolArgs: { file_path: path },
        parentToolCallId: `capture-call-${index}`,
        agentName: agent,
      });
      const messages = [
        {
          id: "capture-task-user-0",
          role: "user" as const,
          content: "帮我审一下 store 的改动",
          createdAt: new Date(base - 30_000).toISOString(),
          status: "complete" as const,
        },
        delegation(0, "code-reviewer", "check the store diff", "completed", 32_000),
        delegateRow(0, "code-reviewer", "apps/desktop/src/stores/app-store.ts"),
        {
          id: "capture-task-answer-0",
          role: "assistant" as const,
          content: "审阅完成：队列按 id 丢弃请求，没有发现回归。",
          createdAt: new Date(base + 40_000).toISOString(),
          status: "complete" as const,
        },
        {
          id: "capture-task-user-1",
          role: "user" as const,
          content: "再并行看下 runtime 和 shared",
          createdAt: new Date(base + 55_000).toISOString(),
          status: "complete" as const,
        },
        delegation(1, "code-reviewer", "audit agent-runtime", "completed", 48_000),
        delegateRow(1, "code-reviewer", "packages/agent-runtime/src/runtime.ts"),
        delegation(2, "explorer", "map the shared protocol", "running", 0),
      ];
      useAppStore.setState({ messages: messages as any });
    },
    seedChildRunFactsRows: (count = 1) => {
      // Capture-only child-run-facts fixture. The production transcript
      // never mounts a top-level `Task` as an inline tool row (it is a
      // card), so this fixture mounts the production `ToolRow` itself —
      // the default variant, fed the delegate the real
      // `buildTranscriptEntries` collector built over a resume pair —
      // inside the same provider stack `ChatTranscript` wraps it in. The
      // latest segment carries `childRunFacts` with `hasAnswer: false`
      // while its earlier segment credited the answer, so the canonical
      // collector run suppresses the duplicated report. The one kept
      // structural child row is the mixed run's retained inline row.
      // Scoped history is paged explicitly through the stubbed
      // `api.getSession` below — the one real external seam — and must
      // not be fetched while the row is collapsed. Count 0 unmounts the
      // subtree, restores the transcript and the real `api.getSession`.
      if (!window.__PI_CAPTURE__) return;
      (api as any).getSession = originalGetSession;
      unmountChildRunFacts();
      if (count <= 0) {
        useAppStore.setState({ messages: [], subagentHistory: {} });
        return;
      }
      const base = Date.parse("2026-08-14T09:00:00Z");
      const at = (offset: number) => new Date(base + offset).toISOString();
      const factsSessionId = "capture-facts-session";
      const firstCallId = "capture-facts-call-1";
      const latestCallId = "capture-facts-call-2";
      const delegationId = "capture-facts-delegation";
      const reportText = "FACTS-REPORT: the facts path is mapped.";
      // One cold child row per physical position, in session order. The
      // root `Task` records travel as `historyContext`, never as page
      // rows, exactly as the host's scoped read answers.
      const childRow = (id: string, offset: number, extra: object) => ({
        id,
        role: "assistant" as const,
        content: "",
        createdAt: at(offset),
        parentToolCallId: latestCallId,
        agentName: "explorer",
        ...extra,
      });
      const scopedRows = [
        childRow("capture-facts-live-read", 5_000, {
          role: "tool" as const,
          toolName: "Read",
          toolCallId: "capture-facts-live-read-call",
          toolStatus: "success" as const,
          toolArgs: { file_path: "src/capture/capture-rig.ts" },
        }),
        childRow("capture-facts-child-1", 10_000, { content: "FACTS-OLDER step one: opened the projection" }),
        childRow("capture-facts-child-2", 15_000, {
          role: "tool" as const,
          toolName: "Read",
          toolCallId: "capture-facts-read-2",
          toolStatus: "success" as const,
          toolArgs: { file_path: "src/lib/transcript-projection.ts" },
        }),
        childRow("capture-facts-child-3", 20_000, { content: "FACTS-MID step three: seeded the run from facts" }),
        childRow("capture-facts-child-4", 25_000, {
          role: "tool" as const,
          toolName: "Read",
          toolCallId: "capture-facts-read-4",
          toolStatus: "success" as const,
          toolArgs: { file_path: "src/lib/assistant-turns.ts" },
        }),
        childRow("capture-facts-child-5", 30_000, { content: "FACTS-NEWER step five: found the seam" }),
        childRow("capture-facts-child-6", 35_000, { content: reportText }),
      ];
      const windowStart = 100;
      const cursorOf = (index: number) => windowStart + index;
      const taskRecord = (
        id: string,
        callId: string,
        ownDelegationId: string,
        resume: string | undefined,
        facts: object,
        report: string,
      ) => ({
        id,
        role: "tool" as const,
        content: "",
        createdAt: at(0),
        toolName: "Task",
        toolCallId: callId,
        toolStatus: "success" as const,
        toolArgs: {
          agent: "explorer",
          description: "map the facts path",
          task: "map the facts path",
          ...(resume ? { resume } : {}),
        },
        toolResult: {
          content: [{ type: "text", text: report }],
          details: {
            delegationId: ownDelegationId,
            status: "completed" as const,
            startedAt: base,
            completedAt: base + 90_000,
            turns: 2,
            toolCalls: 4,
          },
        },
        childRunFacts: facts,
      });
      const firstTask = taskRecord(
        "capture-facts-task-1",
        firstCallId,
        delegationId,
        undefined,
        { firstAgentName: "explorer", hasRunFacts: true, hasAnswer: true },
        reportText,
      );
      const latestTask = taskRecord(
        "capture-facts-task-2",
        latestCallId,
        "capture-facts-delegation-2",
        delegationId,
        { firstAgentName: "explorer", hasRunFacts: true, hasAnswer: false },
        reportText,
      );
      const retainedRead = {
        id: "capture-facts-live-read",
        role: "tool" as const,
        content: "",
        createdAt: at(5_000),
        toolName: "Read",
        toolCallId: "capture-facts-live-read-call",
        toolStatus: "success" as const,
        toolArgs: { file_path: "src/capture/capture-rig.ts" },
        parentToolCallId: latestCallId,
        agentName: "explorer",
      };
      // Mirror the host's physical paging: `messageBefore` ends a page
      // at that cursor (the runtime's newer read asks from beyond the
      // held end, and the tail page answers), and the window's own
      // bounds state which ends remain pageable. The initial page is
      // the content-capped newest page: rows newer than the cap remain,
      // so both ends page.
      const pageFor = (options: any) => {
        const before = options?.messageBefore as number | undefined;
        if (before !== undefined && before > cursorOf(scopedRows.length)) {
          return {
            messages: scopedRows.slice(4),
            messageStart: cursorOf(4),
            messageEnd: before,
            hasMoreBefore: true,
            hasMoreAfter: false,
          };
        }
        if (before !== undefined) {
          const pageEnd = Math.min(scopedRows.length, Math.max(0, before - windowStart));
          const start = Math.max(0, pageEnd - 3);
          return {
            messages: scopedRows.slice(start, pageEnd),
            messageStart: cursorOf(start),
            messageEnd: cursorOf(pageEnd),
            hasMoreBefore: start > 0,
            hasMoreAfter: pageEnd < scopedRows.length,
          };
        }
        const start = 3;
        return {
          messages: scopedRows.slice(start),
          messageStart: cursorOf(start),
          messageEnd: cursorOf(scopedRows.length),
          hasMoreBefore: start > 0,
          hasMoreAfter: true,
        };
      };
      (api as any).getSession = async (id: string, options?: any) => {
        const calls = ((window as any).__PI_CAPTURE_GET_CALLS__ ??= [] as unknown[]);
        calls.push({ id, options: options ?? null });
        const hold = (window as any).__PI_CAPTURE_GET_HOLD__ as Promise<void> | undefined;
        if (hold) await hold;
        const page = pageFor(options);
        return {
          session: {
            id,
            messages: page.messages,
            messageStart: page.messageStart,
            messageEnd: page.messageEnd,
            hasMoreBefore: page.hasMoreBefore,
            hasMoreAfter: page.hasMoreAfter,
            historyScope: { kind: "delegation", id: delegationId },
            historyContext: [firstTask, latestTask],
          },
        };
      };
      (window as any).__PI_CAPTURE_GET_CALLS__ = [];
      (window as any).__PI_CAPTURE_GET_HOLD__ = undefined;
      const messages = [
        {
          id: "capture-facts-user",
          role: "user" as const,
          content: "map the facts path",
          createdAt: at(-30_000),
          status: "complete" as const,
        },
        firstTask,
        latestTask,
        retainedRead,
        {
          id: "capture-facts-answer",
          role: "assistant" as const,
          content: "the facts path is mapped",
          createdAt: at(60_000),
          status: "complete" as const,
        },
      ];
      useAppStore.setState({
        messages: messages as any,
        activeSessionId: factsSessionId,
        subagentHistory: {},
      });
      // The delegate run is whatever the canonical collector built over
      // this conversation — the same object `buildTranscriptEntries`
      // attaches to the latest segment's activity item in production.
      const { entries } = buildTranscriptEntries(messages as any);
      let delegate: unknown;
      for (const entry of entries) {
        if (entry.kind !== "assistant-turn") continue;
        for (const part of entry.parts) {
          if (part.kind !== "activity") continue;
          for (const item of part.items) {
            if (item.kind === "tool" && item.message.id === latestTask.id) {
              delegate = item.delegate;
            }
          }
        }
      }
      if (!delegate) {
        throw new Error("capture-facts: collector built no delegate run for the latest segment");
      }
      // Mount the production row in the provider stack the real
      // transcript wraps it in, in a frame the scene can find and the
      // rig can tear down. Nothing is mocked but `api.getSession`.
      factsHost = document.createElement("div");
      factsHost.id = "capture-child-run-facts";
      document.body.appendChild(factsHost);
      const row = createElement(TranscriptDisclosureProvider, {
        sessionId: factsSessionId,
        children: createElement(SubagentTitleProvider, {
          messages: messages as any,
          children: createElement(SubagentChainMetricsProvider, {
            messages: messages as any,
            children: createElement(SubagentChainKeyProvider, {
              messages: messages as any,
              children: createElement(SlotSessionProvider, {
                sessionId: factsSessionId,
                children: createElement(ToolRow, {
                  message: latestTask as any,
                  delegate: delegate as any,
                }),
              }),
            }),
          }),
        }),
      });
      factsRoot = createRoot(factsHost);
      factsRoot.render(row);
    },
    seedPlugins: (count = 4) => {
      // Capture-only plugins fixture (plugins index scenes); count 0 clears.
      // One sample per row group so the D169 bands are all exercised, and one
      // sample per new contribution kind so the capability/service chips do.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ plugins: [] });
        (api as any).listPluginServices = originalListPluginServices;
        (api as any).marketSearch = originalMarketSearch;
        (api as any).marketGetDetail = originalMarketDetail;
        return;
      }
      (api as any).marketGetDetail = async (id: string) => ({
        plugin: {
          id,
          name: "Git Insights",
          description: "Summarizes repository activity into a review panel.",
          author: "Pi Labs",
          latestVersion: "1.5.0",
          downloads: 12840,
          updatedAt: "2026-08-21T09:00:00.000Z",
          categories: ["productivity"],
          permissionSummary: ["fs.read", "fs.write", "ui.panel", "notify"],
          permissions: ["fs.read", "fs.write", "ui.panel", "notify"],
          verified: true,
          trust: "verified",
          installed: true,
          installedVersion: "1.4.2",
          updateAvailable: true,
          installable: true,
          homepage: "https://example.invalid/git-insights",
          repository: "https://github.com/example/git-insights",
          safetyNotes: "Writes only under docs/ and Markdown files in the workspace.",
          readmeMarkdown: "# Git Insights\n\nA review panel for repository activity.",
          versions: [
            {
              version: "1.5.0",
              publishedAt: "2026-08-21T09:00:00.000Z",
              changelog: "Adds a per-author heatmap.",
              shasum: "capture",
              url: "https://example.invalid/git-insights-1.5.0.piplug",
              size: 48210,
            },
            {
              version: "1.4.2",
              publishedAt: "2026-07-02T09:00:00.000Z",
              changelog: "Fixes a stale cache after branch switches.",
              shasum: "capture",
              url: "https://example.invalid/git-insights-1.4.2.piplug",
              size: 47100,
            },
          ],
        },
      });
      // The marketplace tab searches the catalog over IPC, which is offline
      // in the capture rig; stand in with a card per trust tier and state.
      (api as any).marketSearch = async () => ({
        plugins: [
          {
            id: "pi.git-insights",
            name: "Git Insights",
            description: "Summarizes repository activity into a review panel.",
            author: "Pi Labs",
            latestVersion: "1.5.0",
            downloads: 12840,
            updatedAt: "2026-08-21T09:00:00.000Z",
            categories: ["productivity"],
            permissionSummary: ["fs.read", "fs.write", "ui.panel"],
            verified: true,
            trust: "verified",
            installed: true,
            installedVersion: "1.4.2",
            updateAvailable: true,
            installable: true,
          },
          {
            id: "pi.markdown-tools",
            name: "Markdown Tools",
            description: "Formats tables and normalizes headings on demand.",
            author: "Community",
            latestVersion: "0.9.0",
            downloads: 3210,
            updatedAt: "2026-07-30T09:00:00.000Z",
            categories: ["editing"],
            permissionSummary: ["clipboard.read", "clipboard.write"],
            trust: "community",
            installed: true,
            installedVersion: "0.9.0",
            installable: true,
          },
          {
            id: "pi.deploy-preview",
            name: "Deploy Preview",
            description:
              "Builds a preview deployment for the current branch and links it in the transcript.",
            author: "Pi Labs",
            latestVersion: "0.4.1",
            downloads: 980,
            updatedAt: "2026-08-02T09:00:00.000Z",
            categories: ["productivity"],
            permissionSummary: ["net.fetch", "ui.panel"],
            verified: true,
            trust: "verified",
            installable: true,
          },
          {
            id: "pi.sql-explorer",
            name: "SQL Explorer",
            description: "Browse local databases and paste query results into chat.",
            author: "Data Tools",
            latestVersion: "2.1.0",
            downloads: 5602,
            updatedAt: "2026-08-15T09:00:00.000Z",
            categories: ["data"],
            permissionSummary: ["fs.read", "process.spawn"],
            trust: "community",
            installable: false,
          },
        ],
      });
      // The rows read service state straight from IPC, which reports nothing
      // for a fixture plugin; stand in for the supervisor here.
      (api as any).listPluginServices = async () => [
        {
          pluginId: "pi.git-insights",
          serviceId: "indexer",
          label: "Repository indexer",
          state: "running",
          restarts: 0,
        },
        {
          pluginId: "pi.markdown-tools",
          serviceId: "watcher",
          label: "Document watcher",
          state: "failed",
          restarts: 3,
          message: "start() threw: ENOENT",
        },
      ];
      const samples: PluginSummary[] = [
        {
          id: "pi.deploy-preview",
          name: "Deploy Preview",
          version: "0.4.1",
          enabled: true,
          source: "installed",
          status: "load_error",
          errorMessage: "Manifest declares net.fetch but the grant is missing.",
          permissions: ["net.fetch", "ui.panel"],
          capabilities: ["panel", "tools", "mcp"],
          author: "Pi Labs",
          description: "Builds a preview deployment for the current branch.",
        },
        {
          id: "pi.git-insights",
          name: "Git Insights",
          version: "1.4.2",
          enabled: true,
          source: "marketplace",
          status: "ready",
          permissions: ["fs.read", "fs.write", "ui.panel", "notify"],
          fs: {
            read: { root: "workspace", scope: ["**/*"] },
            write: { root: "workspace", scope: ["docs/**", "*.md"] },
          },
          capabilities: ["panel", "commands", "skills", "services", "bus"],
          author: "Pi Labs",
          description: "Summarizes repository activity into a review panel.",
          updateAvailable: {
            version: "1.5.0",
            shasum: "capture",
            url: "https://example.invalid/git-insights-1.5.0.piplug",
          },
        },
        {
          id: "pi.markdown-tools",
          name: "Markdown Tools",
          version: "0.9.0",
          enabled: true,
          source: "marketplace",
          status: "ready",
          permissions: ["clipboard.read", "clipboard.write", "ui.panel"],
          capabilities: ["commands", "themes", "services"],
          author: "Community",
          description: "Formats tables and normalizes headings on demand.",
          autoUpdate: true,
        },
        {
          id: "pi.scratchpad",
          name: "Scratchpad",
          version: "dev",
          enabled: false,
          source: "dev",
          status: "disabled",
          permissions: ["ui.panel"],
          author: "Local build",
          description: "A local panel for quick notes beside the transcript.",
        },
      ];
      useAppStore.setState({ plugins: samples.slice(0, count) });
    },
    seedExtensions: (count = 3) => {
      // Capture-only fixture for the Settings > Agent capability pages. Those
      // pages read
      // straight from IPC into local state rather than the store, so the rig
      // has to stand in for the host rather than seed a slice; count 0 puts
      // the real calls back.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        (api as any).listMcpServers = originalListMcpServers;
        (api as any).listUserSkills = originalListUserSkills;
        (api as any).agentCatalog = originalAgentCatalog;
        (api as any).listAgents = originalListAgents;
        (api as any).listProjects = originalListProjects;
        return;
      }
      const projects: ProjectRecord[] = [
        {
          id: 1,
          path: "/Users/pi/work/api",
          name: "api",
          pinned: true,
          createdAt: 0,
          lastOpenedAt: 0,
        },
        {
          id: 2,
          path: "/Users/pi/work/web",
          name: "web",
          pinned: false,
          createdAt: 0,
          lastOpenedAt: 0,
        },
        {
          id: 3,
          path: "/Users/pi/personal/site",
          name: "site",
          pinned: false,
          createdAt: 0,
          lastOpenedAt: 0,
        },
      ];
      // One server per connection state, so the row glyph's whole colour range
      // is exercised, and one per activation state.
      const stamp = "2026-08-04T09:00:00.000Z";
      const servers: McpServerRecord[] = (
        [
        {
          id: "context7",
          label: "Context7",
          level: "global",
          description: "Up-to-date library documentation.",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: {},
          enabled: true,
          scope: { mode: "global", projects: [] },
        },
        {
          id: "linear",
          label: "Linear",
          level: "global",
          description: "Issues and cycles for the work tracker.",
          transport: "http",
          url: "https://mcp.linear.app/sse",
          headers: { Authorization: "Bearer •••" },
          enabled: true,
          scope: { mode: "projects", projects: ["/Users/pi/work/api"] },
        },
        {
          id: "postgres",
          label: "Postgres",
          level: "project",
          projectPath: "/Users/pi/work/api",
          description: "Runs read-only queries against the dev database.",
          transport: "stdio",
          command: "mcp-server-postgres",
          args: ["postgresql://localhost/dev"],
          env: {},
          enabled: true,
          scope: { mode: "projects", projects: [] },
        },
        {
          id: "figma",
          label: "Figma",
          level: "project",
          projectPath: "/Users/pi/work/api",
          description: "Reads frames and design tokens from a file.",
          transport: "stdio",
          command: "figma-mcp",
          args: [],
          env: {},
          enabled: false,
          scope: { mode: "global", projects: [] },
        },
        ] as Array<Omit<McpServerRecord, "createdAt" | "updatedAt">>
      ).map((server) => ({ ...server, createdAt: stamp, updatedAt: stamp }));
      const statuses: McpServerStatus[] = [
        {
          serverId: "context7",
          state: "ready",
          toolCount: 2,
          toolNames: ["resolve-library-id", "get-library-docs"],
          updatedAt: 0,
        },
        { serverId: "linear", state: "connecting", toolCount: 0, updatedAt: 0 },
        {
          serverId: "postgres",
          state: "failed",
          toolCount: 0,
          message: "spawn mcp-server-postgres ENOENT",
          updatedAt: 0,
        },
        { serverId: "figma", state: "idle", toolCount: 0, updatedAt: 0 },
      ];
      const skills: UserSkillRecord[] = [
        {
          id: "release-notes",
          name: "Release Notes",
          level: "global",
          description:
            "Turn a range of commits into release notes grouped by user-visible change.",
          enabled: true,
          scope: { mode: "global", projects: [] },
          source: "created",
          path: "/Users/pi/.agents/skills/release-notes/SKILL.md",
          sizeBytes: 2_412,
          createdAt: "2026-07-30T10:00:00.000Z",
          updatedAt: "2026-08-04T09:12:00.000Z",
        },
        {
          id: "api-review",
          name: "API Review",
          level: "project",
          projectPath: "/Users/pi/work/api",
          description:
            "Check a handler against the house rules for pagination, errors, and auth.",
          enabled: true,
          scope: { mode: "projects", projects: ["/Users/pi/work/api"] },
          source: "created",
          path: "/Users/pi/.agents/skills/api-review/SKILL.md",
          sizeBytes: 7_940,
          createdAt: "2026-07-12T10:00:00.000Z",
          updatedAt: "2026-08-01T16:30:00.000Z",
        },
        {
          id: "incident-writeup",
          name: "Incident Writeup",
          level: "global",
          description: "Draft a blameless postmortem from a timeline of events.",
          enabled: false,
          scope: { mode: "global", projects: [] },
          source: "imported",
          path: "/Users/pi/.agents/skills/incident-writeup/SKILL.md",
          sizeBytes: 118_400,
          createdAt: "2026-06-02T10:00:00.000Z",
          updatedAt: "2026-06-02T10:00:00.000Z",
        },
      ];
      // One global definition per state the row can report: active, customized,
      // builtin replacement, and turned off.
      const agents: AgentDefinition[] = [
        {
          id: "log-reader",
          name: "log-reader",
          description: "Read a build log end to end and report the first real failure with its file and line.",
          prompt: "You are log-reader.\n",
          tools: ["Read", "Grep", "Bash"],
          enabled: true,
          scope: "global",
          source: { scope: "global", path: "/Users/pi/.agents/agents/log-reader.md" },
        },
        {
          id: "schema-diff",
          name: "schema-diff",
          description: "Compare the migration files on a branch against the committed schema and list what drifted.",
          prompt: "You are schema-diff.\n",
          tools: ["Read", "Glob", "Grep"],
          model: { providerId: "anthropic", modelId: "claude-haiku-4-5" },
          thinkingLevel: "low",
          enabled: true,
          scope: "global",
          source: { scope: "global", path: "/Users/pi/.agents/agents/schema-diff.md" },
        },
        {
          id: "explorer",
          name: "explorer",
          description: "My own explorer, with the repository's layout written into the prompt.",
          prompt: "You are explorer.\n",
          tools: ["Read", "Glob", "Grep"],
          enabled: true,
          scope: "global",
          source: { scope: "global", path: "/Users/pi/.agents/agents/explorer.md" },
        },
        {
          id: "release-drafter",
          name: "release-drafter",
          description: "Draft the release notes for a tag range, grouped by user-visible change.",
          prompt: "You are release-drafter.\n",
          tools: ["Read", "Grep"],
          enabled: false,
          scope: "global",
          source: { scope: "global", path: "/Users/pi/.agents/agents/release-drafter.md" },
        },
        {
          id: "default",
          name: "",
          description: "The shipped default agent.",
          prompt: "You are the default agent.\n",
          tools: "*",
          enabled: true,
          scope: "builtin",
        },
      ];
      const rowsForQuery = <T extends { level?: string; projectPath?: string }>(
        rows: readonly T[],
        query: { level?: string; projectPath?: string } = {},
      ) =>
        rows.filter(
          (row) =>
            (!query.level || row.level === query.level) &&
            (!query.projectPath || !row.projectPath || row.projectPath === query.projectPath),
        );
      (api as any).listProjects = async () => ({ projects });
      (api as any).listMcpServers = async (query: { level?: string; projectPath?: string } = {}) => {
        const filtered = rowsForQuery(servers, query);
        return {
          servers: filtered,
          statuses: statuses.filter((status) => filtered.some((server) => server.id === status.serverId)),
        };
      };
      (api as any).listUserSkills = async (query: { level?: string; projectPath?: string } = {}) => ({
        skills: rowsForQuery(skills, query).slice(0, count),
      });
      (api as any).listAgents = async () => ({ agents });
      (api as any).agentCatalog = async () => ({
        agents,
        organization: { parents: { explorer: "default" } },
        diagnostics: [],
        projectPath: "/Users/pi/work/api",
      });
    },
    seedPluginThemes: (count = 2) => {
      // Capture-only theme fixture: plugin themes share the built-in grid on
      // the general settings page, so the rig needs some to render.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({ pluginThemes: [] });
        return;
      }
      const samples: PluginTheme[] = [
        {
          id: "plugin:pi.markdown-tools:midnight",
          pluginId: "pi.markdown-tools",
          themeId: "midnight",
          label: "Midnight",
          base: "dark",
          css: "",
        },
        {
          id: "plugin:pi.markdown-tools:parchment",
          pluginId: "pi.markdown-tools",
          themeId: "parchment",
          label: "Parchment",
          base: "light",
          css: "",
        },
      ];
      useAppStore.setState({ pluginThemes: samples.slice(0, count) });
    },
    seedNotifications: (count = 105) => {
      // Capture-only notification fixture; count 0 restores an empty inbox.
      if (!window.__PI_CAPTURE__) return;
      if (count <= 0) {
        useAppStore.setState({
          notifications: [],
          unreadNotificationCount: 0,
          refreshNotifications: originalRefreshNotifications,
        });
        return;
      }
      const now = Date.now();
      const titles = [
        "重新设计设置页面插件板块手机端 UI 布局并验证所有断点",
        "修复 host-core 启动失败并补充错误恢复测试",
        "同步代码",
      ];
      // The inbox lists failures only, so every fixture row is a failure.
      const notifications = Array.from({ length: count }, (_, index) => ({
        id: `capture-notification-${index}`,
        kind: "task.failed" as const,
        sessionId: `capture-session-${index}`,
        sessionTitle: titles[index] ?? `后台任务 ${index + 1}`,
        turnId: `capture-turn-${index}`,
        ...(index % 2 === 1 ? { errorCode: "MODEL_REQUEST_TIMEOUT" } : {}),
        createdAt: new Date(now - (index + 1) * 60_000).toISOString(),
        readAt: index === 2 ? new Date(now - 30_000).toISOString() : null,
      }));
      useAppStore.setState({
        notifications,
        unreadNotificationCount: notifications.reduce(
          (total, notification) => total + (notification.readAt ? 0 : 1),
          0,
        ),
        refreshNotifications: async () => undefined,
      });
    },
    seedSidebarStatuses: () => {
      if (!window.__PI_CAPTURE__) return null;
      const sessions = useAppStore.getState().sessions.slice(0, 4);
      if (sessions.length < 4) return null;
      const [selected, running, completed, failed] = sessions;
      useAppStore.setState({
        page: "chat",
        activeSessionId: selected.id,
        isRunning: false,
        runningSessions: { [running.id]: true },
        sessionOutcomes: {
          [completed.id]: "completed",
          [failed.id]: "failed",
        },
      });
      return {
        selected: selected.id,
        running: running.id,
        completed: completed.id,
        failed: failed.id,
      };
    },
    getRendererWorkingSet: (expectedSessionId?: string) => {
      // Read-only diagnostics: never seeds, patches `api.*`, or mutates
      // the store. Returns content-free scalars only (see working-set.ts).
      if (!window.__PI_CAPTURE__ && !window.__PI_WORKING_SET__) return null;
      const state = useAppStore.getState();
      const scalars = sessionTranscriptCacheScalars(state.activeSessionId ?? null);
      // The already-optional expected session doubles as the requested
      // cache-membership probe: identity proof for one candidate session
      // without exposing any id in the result.
      const requestedScalars = expectedSessionId
        ? sessionTranscriptCacheScalars(expectedSessionId)
        : null;
      return readRendererWorkingSet(state, {
        expectedSessionId,
        cacheCounts: {
          entries: scalars.entries,
          rows: scalars.rows,
          includesActiveSession: scalars.includesSession,
          estimatedBytes: scalars.estimatedBytes,
          byteBudget: scalars.byteBudget,
          sessionEstimatedBytes: scalars.sessionEstimatedBytes,
          protectedEstimatedBytes: scalars.protectedEstimatedBytes,
          entryEstimatedBytesDesc: scalars.entryEstimatedBytesDesc,
          requestedSessionIncludes: requestedScalars?.includesSession ?? null,
          requestedSessionEstimatedBytes:
            requestedScalars?.sessionEstimatedBytes ?? null,
        },
      });
    },
    ensureVisualFixtures: async () => {
      // Destructive fixture seeding is capture-rig only; the rig sets
      // __PI_CAPTURE__ before invoking (see electron/main capture suite).
      if (!window.__PI_CAPTURE__) return;
      // Optical hero title length: short folder basenames under-ink vs Codex gold.
      const ws = useAppStore.getState().workspace;
      if (ws?.path) {
        const base = (ws.name || ws.path.split(/[\/]/).filter(Boolean).pop() || "").trim();
        if (base.length > 0 && base.length < 12) {
          useAppStore.setState({
            workspace: { ...ws, name: "PI-Desktop" },
          });
        }
      }
      // Seed representative session titles for capture residuals (data band).
      try {
        await useAppStore.getState().refreshSessions();
        const englishNoise = new Set([
          "Tighten composer elevation",
          "Dark theme night plate",
          "Sidebar recents density",
          "Settings appearance polish",
          "Plugins empty state",
          "Fix TypeScript build errors",
          "Exploring repository structure",
        ]);
        for (const s of useAppStore.getState().sessions || []) {
          if (englishNoise.has((s.title || "").trim())) {
            try {
              await api.deleteSession(s.id);
            } catch {
              // ignore
            }
          }
        }
        await useAppStore.getState().refreshSessions();
        const existing = new Set(
          (useAppStore.getState().sessions || []).map((s) => (s.title || "").trim()),
        );
        const titles = [
          "同步代码",
          "你好",
          "终止进程里面有一个注册机的",
          "加一下",
          "帮我彻底卸载比特浏览器",
          "帮我配置一下这个项目并启动",
          "重新设计设置页面插件板块手机端ui布局",
          "制作台的布局重新设计，需要现代化简",
        ];
        for (const title of titles) {
          if (existing.has(title)) continue;
          if ((useAppStore.getState().sessions?.length ?? 0) >= 14) break;
          await api.createSession({ title });
          existing.add(title);
        }
        await useAppStore.getState().refreshSessions();
        const preferred = useAppStore
          .getState()
          .sessions.find((s) => (s.title || "").trim() === "同步代码");
        if (preferred) {
          try {
            const raw = localStorage.getItem("pi.desktop.pinnedSessions");
            const parsed = raw ? JSON.parse(raw) : [];
            const pins = Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
            if (!pins.includes(preferred.id)) {
              localStorage.setItem(
                "pi.desktop.pinnedSessions",
                JSON.stringify([preferred.id, ...pins].slice(0, 40)),
              );
            }
          } catch {
            // ignore
          }
          await useAppStore.getState().selectSession(preferred.id);
        }
      } catch {
        // optional capture-only fixture
      }
    },
  };
  return {
    ...methods,
    dispose: () => {
      unmountChildRunFacts();
      useAppStore.setState({
        refreshNotifications: originalRefreshNotifications,
      });
      api.listPluginServices = originalListPluginServices;
      api.marketSearch = originalMarketSearch;
      api.marketGetDetail = originalMarketDetail;
      api.listMcpServers = originalListMcpServers;
      api.listUserSkills = originalListUserSkills;
      api.agentCatalog = originalAgentCatalog;
      api.listAgents = originalListAgents;
      api.listProjects = originalListProjects;
      api.getSession = originalGetSession;
    },
  };
}
