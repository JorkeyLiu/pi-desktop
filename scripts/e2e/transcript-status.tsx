import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import type { AgentActivity, UiMessage } from "@pi-desktop/shared";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

/** A turn stays visibly active even when its latest output stops changing. */
export async function transcriptStatusProbe() {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
  const host = document.createElement("div");
  host.style.cssText =
    "position:absolute;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const initial = useAppStore.getState();
  const root = createRoot(host);
  const failures: string[] = [];
  const checks: string[] = [];
  const check = (value: unknown, label: string) => {
    checks.push(label);
    if (!value) failures.push(label);
  };
  const sessionId = "status-lifecycle";
  const createdAt = new Date().toISOString();
  const user: UiMessage = {
    id: "user",
    role: "user",
    content: "Inspect the workspace",
    createdAt,
  };
  const answer: UiMessage = {
    id: "answer",
    role: "assistant",
    content: "I will inspect the files.",
    status: "streaming",
    createdAt,
  };
  const tool: UiMessage = {
    id: "tool",
    role: "tool",
    content: "",
    toolName: "Bash",
    toolCallId: "call",
    toolArgs: { command: "pwd" },
    toolStatus: "running",
    createdAt,
  };
  let props: ComponentProps<typeof ChatTranscript> = {
    sessionId,
    messages: [user],
    isRunning: true,
  };
  const render = async (update: Partial<typeof props> = {}) => {
    props = { ...props, ...update };
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <ChatTranscript {...props} />
        </I18nextProvider>,
      ),
    );
    // Let React commit the deferred transcript projection before inspecting it.
    for (let task = 0; task < 2; task++) {
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve();
        };
        channel.port2.postMessage(null);
      });
    }
  };
  const activity = (value: AgentActivity | undefined) => {
    flushSync(() =>
      useAppStore.setState({
        agentStatuses: {
          [sessionId]: {
            sessionId,
            isRunning: true,
            pendingToolConfirmations: 0,
            activity: value,
          },
        },
      }),
    );
  };
  const indicator = (id: string) => host.querySelector(`[data-testid="${id}"]`);
  const oneStatus = (id: string, label: string) => {
    const lane = host.querySelector(".transcript-runtime-status");
    check(lane?.childElementCount === 1 && Boolean(indicator(id)), label);
    check(
      indicator(id)?.getAttribute("role") === "status",
      `${label}: accessible status`,
    );
    check(
      !host.querySelector(".message-row.assistant .message-actions"),
      `${label}: running turn has no empty action toolbar`,
    );
  };
  const noStatus = (label: string) =>
    check(!host.querySelector(".transcript-runtime-status > *"), label);
  // Settled assistant actions are asserted by accessible name, not by an
  // anonymous button count. These fixture scenarios are in the editable +
  // anchored case: the fixture session is not registered in the store, so
  // sessionAllows defaults canEditMessages to true, and every settled turn
  // here is preceded by a top-level user message (the delete-after anchor).
  // In that case the toolbar is exactly Copy, Fork, Regenerate (chat.retry),
  // and Delete-after. Delete-after alone follows the running gate
  // (disabled while isRunning), so callers state that expectation explicitly.
  // Anchorless and read-only gating of the
  // same actions is covered by transcript-delete-menu.test.mjs.
  const settledActionsAvailable = (
    turn: Element | null,
    deleteAfterDisabled = false,
  ) => {
    if (!turn) return false;
    const expected = [
      i18n.t("chat.copy"),
      i18n.t("chat.forkResponse"),
      i18n.t("chat.retry"),
      i18n.t("chat.deleteAfterThisTurn"),
    ];
    const buttons = [
      ...turn.querySelectorAll<HTMLButtonElement>(".message-actions button"),
    ];
    const labels = buttons.map((button) => button.getAttribute("aria-label"));
    const deleteAfter = i18n.t("chat.deleteAfterThisTurn");
    return (
      buttons.length === expected.length &&
      expected.every((label) => labels.includes(label)) &&
      buttons.every(
        (button) =>
          button.getAttribute("aria-label") === deleteAfter
            ? button.disabled === deleteAfterDisabled
            : !button.disabled,
      )
    );
  };
  // The later boundary is permanent furniture between the tail and the runtime
  // status lane (ADR 0331), so geometry contracts measure past its reserved row
  // instead of folding that row into the gap they assert.
  const statusGap = (from: Element | null, label: Element | null) => {
    const boundary = host.querySelector(".transcript-later-boundary");
    const furniture = boundary?.getBoundingClientRect().height ?? 0;
    return from && label
      ? label.getBoundingClientRect().top - from.getBoundingClientRect().bottom - furniture
      : Number.NaN;
  };
  try {
    for (const mode of ["detailed", "compact"] as const) {
      flushSync(() =>
        useAppStore.setState({
          settings: {
            defaultMode: "agent",
            theme: "light",
            enterToSend: true,
            onboardingDismissed: true,
            thinkingDisplayMode: mode,
          },
          agentStatuses: {},
          pendingPlans: {},
        }),
      );
      await render({
        sessionId,
        messages: [user],
        isRunning: true,
        readingWindow: false,
      });
      oneStatus("working-indicator", `${mode}: send before first event`);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const userBubble = host.querySelector(".message-row.user .message-bubble");
      const waitingLabel = indicator("working-indicator")?.querySelector(".working-indicator-label");
      const initialGap = statusGap(userBubble, waitingLabel);
      check(Math.abs(initialGap - 52) <= 0.01,
        `${mode}: initial wait retains the user action row (${initialGap}px)`);

      await render({ messages: [{ ...user, revisionCount: 3, activeRevision: 2 }] });
      for (const width of [window.innerWidth, 320]) {
        host.style.width = `${width}px`;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const buttons = [...host.querySelectorAll<HTMLButtonElement>(".message-row.user .message-actions button")];
        const copy = buttons.find((button) => button.getAttribute("aria-label") === i18n.t("chat.copy"));
        check(buttons.length === 5 && copy && !copy.disabled &&
          buttons.filter((button) => button !== copy).every((button) => button.disabled),
          `${mode}/${width}: copy available; edit, delete and revisions disabled during wait`);
        copy?.focus();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const status = host.querySelector(".transcript-runtime-status")?.getBoundingClientRect();
        check(Boolean(status) && buttons.every((button) => {
          const box = button.getBoundingClientRect();
          return status && (box.left >= status.right || box.top >= status.bottom || box.right <= status.left || box.bottom <= status.top);
        }), `${mode}/${width}: status and all user action hit targets do not overlap`);
        const box = copy?.getBoundingClientRect();
        check(copy && document.activeElement === copy && box &&
          copy.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
          `${mode}/${width}: copy receives keyboard focus and pointer hit`);
      }
      host.style.width = "";
      // Without a selection no surface opens its own menu: the background and
      // buttons must not fabricate one.
      for (const target of [
        host.querySelector(".transcript-runtime-status"),
        host.querySelector(".message-row.user .message-bubble"),
      ]) {
        flushSync(() => target?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 80, clientY: 160 })));
        check(!document.querySelector('[role="menu"]'),
          `${mode}: no selection opens no transcript menu`);
      }
      // A real selection in the bubble opens the selected-text menu; collapsing
      // it and right-clicking again opens nothing.
      const bubble = host.querySelector(".message-row.user .message-bubble");
      const selection = window.getSelection();
      if (bubble && selection) {
        const range = document.createRange();
        range.selectNodeContents(bubble);
        selection.removeAllRanges();
        selection.addRange(range);
        // Click inside the selected words themselves: the transcript gate
        // requires the pointer to hit the selection geometry.
        const firstRect = selection.getRangeAt(0).getClientRects()[0];
        const point = firstRect
          ? { x: firstRect.left + Math.min(2, firstRect.width / 2), y: firstRect.top + firstRect.height / 2 }
          : { x: 80, y: 160 };
        flushSync(() => bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: point.x, clientY: point.y })));
        check(document.querySelector('[role="menu"]')?.getAttribute("aria-label") === i18n.t("chat.messageMenu"),
          `${mode}: chat.messageMenu retains selected-text menu ownership`);
        const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
        check(items.join("|") === [i18n.t("chat.copy"), i18n.t("chat.quote")].join("|"),
          `${mode}: selected-text menu offers only Copy and Quote`);
        flushSync(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        selection.removeAllRanges();
        flushSync(() => bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 80, clientY: 160 })));
        check(!document.querySelector('[role="menu"]'),
          `${mode}: collapsed caret opens no transcript menu`);
      } else {
        check(false, `${mode}: bubble selection setup`);
      }
      activity({ phase: "waiting-model", since: Date.now() });
      oneStatus("run-activity-indicator", `${mode}: first wait receives phase changes`);
      await render({ isRunning: false });
      check(!host.querySelector(".transcript-runtime-status") &&
        host.querySelectorAll(".message-row.user button:disabled").length === 0,
        `${mode}: cancelling before output restores user actions and normal row`);
      activity(undefined);
      await render({ messages: [user, answer], isRunning: true });
      oneStatus("working-indicator", `${mode}: partial answer remains active`);
      // Geometry needs painted content, including content-visibility layout.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const fragment = host.querySelector(".assistant-turn-fragment");
      const statusLabel = indicator("working-indicator")?.querySelector(
        ".working-indicator-label",
      );
      const gap = statusGap(fragment, statusLabel);
      check(
        Math.abs(gap - 24) <= 0.01,
        `${mode}: status stays adjacent to partial answer (${gap}px)`,
      );
      await render({
        messages: [
          { ...user, id: "older-user" },
          { ...answer, id: "older-answer", status: "complete" },
          user,
          answer,
        ],
      });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const olderTurn = host.querySelector(
        '.assistant-turn:has([data-message-id="older-answer"])',
      );
      check(
        olderTurn && getComputedStyle(olderTurn).paddingBottom === "14px",
        `${mode}: completed history retains its spacing`,
      );
      // The trailing answer is still streaming (isRunning), so Delete-after
      // is present but disabled; the other three actions stay enabled.
      check(
        settledActionsAvailable(olderTurn, true),
        `${mode}: completed history retains Copy, Fork, Regenerate, and Delete-after`,
      );
      await render({ messages: [user, answer], readingWindow: true });
      const readingTurn = host.querySelector(".assistant-turn");
      check(
        readingTurn && getComputedStyle(readingTurn).paddingBottom === "14px",
        `${mode}: history reading retains the normal message spacing`,
      );
      await render({ readingWindow: false });
      // No more deltas: an unchanged streaming message must not erase feedback.
      await render();
      oneStatus("working-indicator", `${mode}: quiet partial answer`);
      await render({ messages: [user, answer, tool] });
      oneStatus("working-indicator", `${mode}: running tool`);
      await render({
        messages: [
          user,
          answer,
          { ...tool, toolStatus: "success", content: "done" },
        ],
      });
      oneStatus(
        "working-indicator",
        `${mode}: completed tool before next status`,
      );
      activity({ phase: "waiting-model", since: Date.now() });
      oneStatus("run-activity-indicator", `${mode}: named model wait`);
      activity(undefined);
      oneStatus("working-indicator", `${mode}: cleared phase keeps fallback`);
      await render({
        messages: [
          user,
          { ...answer, content: "", thinking: "Inspecting files" },
        ],
      });
      oneStatus("working-indicator", `${mode}: thinking only`);
      await render({
        messages: [user, { ...answer, content: "Here is the result." }],
      });
      oneStatus("working-indicator", `${mode}: resumed answer`);
      for (const status of ["complete", "aborted", "error"] as const) {
        await render({
          messages: [user, { ...answer, status }],
          isRunning: false,
        });
        check(
          !host.querySelector(".transcript-runtime-status"),
          `${mode}: ${status} removes lane`,
        );
        const settledTurn = host.querySelector(".assistant-turn");
        check(
          settledTurn && getComputedStyle(settledTurn).paddingBottom === "14px",
          `${mode}: ${status} restores the normal message spacing`,
        );
        check(
          settledActionsAvailable(settledTurn),
          `${mode}: ${status} settled content without error payload retains Copy, Fork, Regenerate, and Delete-after`,
        );
      }
      await render({
        messages: [
          user,
          {
            ...answer,
            status: "error",
            error: {
              code: "UNKNOWN",
              message: "Fixture error",
              retriable: false,
            },
          },
        ],
        isRunning: false,
      });
      check(
        !host.querySelector(".message-row.assistant .message-actions"),
        `${mode}: failed turn has no empty toolbar`,
      );
    }
    await render({ messages: [user, answer], isRunning: true });
    for (const phase of [
      "starting",
      "waiting-model",
      "preparing",
      "recovering",
      "retrying",
    ] as const) {
      activity({ phase, since: Date.now() });
      oneStatus(
        "run-activity-indicator",
        `${phase}: partial text cannot hide runtime phase`,
      );
      check(
        indicator("run-activity-indicator")?.getAttribute("data-phase") ===
          phase,
        `${phase}: correct label owner`,
      );
    }
    activity(undefined);
    await render({ planningState: "planning" });
    oneStatus("planning-indicator", "planning remains visible after output");
    activity({ phase: "waiting-model", since: Date.now() });
    oneStatus(
      "run-activity-indicator",
      "runtime phase takes precedence over planning",
    );
    await render({ askPending: true });
    noStatus("question pending yields to user interaction");
    await render({
      askPending: false,
      pendingPermission: {
        sessionId,
        requestId: "permission",
        toolCallId: "call",
        toolName: "Bash",
        argsPreview: { command: "pwd" },
        risk: "low",
        reason: "fixture",
        receivedAt: Date.now(),
      },
    });
    noStatus("permission pending yields to approval");
    check(
      host.querySelector(".permission-card button"),
      "permission actions remain mounted",
    );
    const permissionTurn = host.querySelector(".assistant-turn");
    check(
      permissionTurn &&
        getComputedStyle(permissionTurn).paddingBottom === "14px",
      "permission card keeps the normal message spacing",
    );
    await render({ pendingPermission: undefined });
    // Plan approval left the renderer with the prompt-only agent model: ADR
    // 0053 supersedes 0052 and nothing consumes `pendingPlans` any more, so a
    // plan proposal has no interactive surface here. The permission card above
    // is the current approval equivalent; resolving it is what restores the
    // runtime phase.
    oneStatus("run-activity-indicator", "approval resolved restores activity");
    await render({ readingWindow: true });
    check(
      !host.querySelector(".transcript-runtime-status"),
      "history reading has no live lane",
    );
    await render({ readingWindow: false });
    oneStatus("run-activity-indicator", "return to latest restores activity");
    await render({ sessionId: "other-session", planningState: undefined });
    oneStatus(
      "working-indicator",
      "session switch cannot inherit another session's phase",
    );
    await render({ sessionId });
    oneStatus(
      "run-activity-indicator",
      "return to running session restores its own phase",
    );
    await render({ isRunning: false });
    noStatus("terminal turn hides even a retained runtime phase");
    return { ok: failures.length === 0, checks, failures };
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    useAppStore.setState({
      settings: initial.settings,
      agentStatuses: initial.agentStatuses,
      pendingPlans: initial.pendingPlans,
    });
  }
}
