import { memo, useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "./ui";
import { IconBot, IconChevronDown, IconChevronUp } from "./icons";
import { SubagentStopButton } from "../features/chat/transcript/SubagentStopButton";
import { formatToolDuration } from "../lib/tool-display";
import {
  dockSubagentDuration,
  dockSummaryCount,
  type DockSubagent,
} from "../features/chat/composer/subagent-dock-model";
import {
  useSubagentDock,
  useSubagentDockExpansion,
} from "../features/chat/composer/hooks/useSubagentDock";
import {
  joinSubagentInfo,
  subagentMetricsParts,
  subagentStateParts,
} from "../lib/subagent-ui-metrics";
import { useChatSessionCapability } from "../hooks/use-chat-session-capability";
import { useAppStore } from "../stores/app-store";

/**
 * Session-wide running subagents, above the composer.
 *
 * It answers one question the transcript cannot answer while the user is
 * typing: which child agents of this session are still working, wherever the
 * turn that spawned them sits in the history. The list is the transcript's own
 * live set (`useSubagentDock`), so it appears and disappears with the same
 * evidence the transcript uses — no completed history, no second source of
 * truth, no placeholder between a delegation settling and the transcript
 * noticing.
 *
 * Collapsed it is one summary line behind the same disclosure caret the todo
 * dock uses; expanded it is one compact row per running child, laid out like
 * the child's own transcript card: the task title with that child's state and
 * live duration beside it, then the role and the figures the child reported for
 * itself on a line of their own. Each row is one open action with its own stop
 * beside it. There is no dock-wide stop: stopping belongs to the row of the
 * child it stops, where the user can see which child it is.
 */
export function SubagentDock({ sessionId }: { sessionId: string }) {
  const { t, i18n } = useTranslation();
  const agents = useSubagentDock(sessionId);
  const [expanded, toggleExpanded] = useSubagentDockExpansion(sessionId);
  // Only the expanded rows consume the tick (their durations); the collapsed
  // summary states just the active count and the head title, so the clock
  // stays gated off while collapsed instead of re-rendering every row each
  // second behind the clipped, aria-hidden content.
  const now = useDockClock(expanded && agents.length > 0);
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const openSubagentTab = useAppStore((state) => state.openSubagentTab);
  // Branch collapse is dock-local view state: ancestors stay visible (and
  // expanded by default) while any descendant is active — the model only
  // retains them then — and the reader may fold a branch without losing
  // the ancestor row itself, which keeps its active-below count.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setCollapsed(new Set()); }, [sessionId]);
  // Both row actions are one stable callback each, keyed only by the
  // delegation id the row hands them at click time. A memo-skipped row
  // therefore keeps a handler that cannot name a stale delegation or
  // title: the row's own agent object is the one it last rendered, and
  // any change to that object re-renders the row with a fresh closure.
  // `openSubagentTab` is a store action; should its identity ever change,
  // this callback changes with it and every row re-renders fresh. These
  // hooks run unconditionally, before the empty early return below:
  // a dock mounted empty must be able to gain its first workers (and
  // lose them again) without the hook count changing between renders.
  const toggleBranch = useCallback((delegationId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(delegationId)) next.delete(delegationId); else next.add(delegationId);
      return next;
    });
  }, []);
  const openDelegation = useCallback(
    (delegationId: string, title: string | undefined) => {
      openSubagentTab(delegationId, title);
    },
    [openSubagentTab],
  );
  if (agents.length === 0) return null;
  const activeCount = dockSummaryCount(agents);
  const head = agents.find((agent) => agent.kind === "active") ?? agents[0]!;
  const headTitle = head.title || t("chat.subagentUnnamed");
  const summary = t("chat.subagentDock.summary", {
    count: activeCount,
    title: headTitle,
  });
  // One parent→children index for this render, built in a single pass in
  // row order: the branch-fold walk below and every row's has-children check
  // read it instead of re-filtering the whole list per row. Sibling order is
  // the list order, exactly as a filter per parent produced it.
  const childrenByParent = new Map<string, DockSubagent[]>();
  for (const agent of agents) {
    if (!agent.parentDelegationId) continue;
    const siblings = childrenByParent.get(agent.parentDelegationId);
    if (siblings) siblings.push(agent);
    else childrenByParent.set(agent.parentDelegationId, [agent]);
  }
  const childrenOf = (delegationId: string): readonly DockSubagent[] => {
    const target = delegationId.trim();
    return target ? childrenByParent.get(target) ?? [] : [];
  };
  const hiddenKeys = new Set<string>();
  for (const agent of agents) {
    if (!agent.delegationId || !collapsed.has(agent.delegationId)) continue;
    const stack = [...childrenOf(agent.delegationId)];
    while (stack.length) {
      const child = stack.pop()!;
      if (hiddenKeys.has(child.key)) continue;
      hiddenKeys.add(child.key);
      if (child.delegationId) stack.push(...childrenOf(child.delegationId));
    }
  }
  const visibleAgents = agents.filter((agent) => !hiddenKeys.has(agent.key));
  return (
    <div className={`subagent-dock${expanded ? " is-expanded" : ""}`}>
      <div className="subagent-dock-header">
        <Button
          type="button"
          variant="ghost"
          className="subagent-dock-toggle"
          aria-expanded={expanded}
          aria-label={t("chat.subagentDock.header", { summary })}
          onClick={toggleExpanded}
        >
          <span className="subagent-dock-header-symbol" aria-hidden>
            ◐
          </span>
          <span className="subagent-dock-header-text">{summary}</span>
          {expanded ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
        </Button>
      </div>
      <div className="subagent-dock-content" aria-hidden={!expanded}>
        <div className="subagent-dock-clip">
          {/* One scrollport for every running row, keyboard reachable only
              while the disclosure is open — the same shape the todo dock
              uses, so a fan-out wider than the box never truncates. */}
          <div
            className="subagent-dock-list"
            role="list"
            tabIndex={expanded ? 0 : -1}
          >
            {visibleAgents.map((agent) => (
              <SubagentDockRow
                key={agent.key}
                agent={agent}
                elapsed={displayedElapsed(agent, now)}
                canOpen={localToolsAllowed}
                hasChildren={agent.delegationId ? childrenOf(agent.delegationId).length > 0 : false}
                collapsed={agent.delegationId ? collapsed.has(agent.delegationId) : false}
                toggleBranch={toggleBranch}
                t={t}
                language={i18n.language}
                openDelegation={openDelegation}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * One dock row, memoized on shallow prop equality. Every prop is chosen
 * so equality means "nothing this row states has changed": the agent is
 * structurally shared by `reuseDockSubagentRows`, `elapsed` is a number
 * (constant for a settled ancestor, advancing only with the dock tick
 * skips the row — and its localized metrics formatting — entirely,
 * collapsed or expanded. Language is a prop, not a subscription in the
 * row: the dock owns the one `useTranslation`, and a language change
 * hands every row a fresh `t`/`language` pair (props a memo cannot
 * bail past), while an unchanged pair keeps its identity. Subscribing
 * each row itself scheduled a second render of any changed row (the
 * hook's mount effect re-sets its translator), formatting the same
 * figures twice.
 */
const SubagentDockRow = memo(function SubagentDockRow({
  agent,
  elapsed,
  canOpen,
  hasChildren = false,
  collapsed = false,
  toggleBranch,
  openDelegation,
  t,
  language,
}: {
  agent: DockSubagent;
  elapsed: number | undefined;
  canOpen: boolean;
  hasChildren?: boolean;
  collapsed?: boolean;
  toggleBranch: (delegationId: string) => void;
  openDelegation: (delegationId: string, title: string | undefined) => void;
  t: TFunction;
  language: string;
}) {
  const delegationId = agent.delegationId;
  const title = agent.title || t("chat.subagentUnnamed");
  const status = agent.creating
    ? t("chat.subagentCreating")
    : agent.kind === "ancestor"
      ? t(`chat.subagentStatus.${agent.outcome ?? "running"}`, { defaultValue: t("chat.subagentDock.waitingOnSubagents") })
      : t("chat.subagentStatus.running");
  const duration =
    elapsed !== undefined
      ? formatToolDuration(elapsed / 1000)
      : "";
  // The same presenter the child card uses: the row cannot state a different
  // figure, in a different order, than the card for the same child does. All
  // four figures are always stated — a reported zero as a zero, an unreported
  // figure as the labelled dash — so the row keeps one height whether or not
  // the child has reported yet.
  const metricsParts = subagentMetricsParts(agent.metrics, t, language);
  const metricsLine = joinSubagentInfo(metricsParts);
  const detail = joinSubagentInfo([
    title,
    agent.role,
    ...metricsParts,
    ...subagentStateParts({ status, duration }),
  ]);
  // Before the Task handle lands there is no delegation id: the row is real
  // work but neither action can target it yet.
  const actionable = Boolean(delegationId);
  return (
    <div className="subagent-dock-row" role="listitem" title={detail} data-depth={agent.depth} data-kind={agent.kind} data-dock-row-key={agent.key}>
      {hasChildren && delegationId ? (
        <Button
          type="button"
          variant="ghost"
          className="subagent-dock-branch-toggle"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "chat.subagentDock.expandBranch" : "chat.subagentDock.collapseBranch", { title })}
          onClick={() => toggleBranch(delegationId)}
        >
          {collapsed ? <IconChevronDown size={12} /> : <IconChevronUp size={12} />}
        </Button>
      ) : null}
      {/* The row body is the open action itself: a native button, so a click
          anywhere on it — and Enter or Space — reaches the child's chain tab.
          The stop control is a sibling instead of a nested button, which keeps
          the DOM valid and makes stopping one child independent of opening
          it. */}
      <Button
        type="button"
        variant="ghost"
        className="subagent-dock-row-main"
        disabled={!actionable || !canOpen}
        onClick={() => {
          if (delegationId) openDelegation(delegationId, agent.title || undefined);
        }}
      >
        <span className="subagent-dock-row-symbol" aria-hidden>
          <IconBot size={14} />
        </span>
        <span className="subagent-dock-row-copy">
          <span className="subagent-dock-row-title-row">
            <span className="subagent-dock-row-title">{title}</span>
            <span className="subagent-dock-row-state">
              <span className="subagent-dock-row-status">{status}</span>
              {duration ? (
                <>
                  <span className="subagent-sep" aria-hidden="true">{" · "}</span>
                  <span className="subagent-dock-row-duration">{duration}</span>
                </>
              ) : null}
            </span>
          </span>
          {/* The figures are never conditional: a child that has reported
              nothing holds the same four labelled slots as one that has. */}
          <span className="subagent-dock-row-info">
            {agent.role ? (
              <span className="subagent-dock-row-role">{agent.role}</span>
            ) : null}
            {agent.role ? (
              <span className="subagent-sep" aria-hidden="true">{" · "}</span>
            ) : null}
            <span className="subagent-dock-row-metrics" title={metricsLine}>
              {metricsLine}
            </span>
            {agent.activeDescendantCount > 0 ? (
              <>
                <span className="subagent-sep" aria-hidden="true">{" · "}</span>
                <span className="subagent-dock-row-active-below">
                  {t("chat.subagentDock.activeBelow", { count: agent.activeDescendantCount })}
                </span>
              </>
            ) : null}
          </span>
        </span>
      </Button>
      {/* Per-row emergency stop, a sibling of the open action: only a row
          carrying a delegation id can stop its one running child, and a
          still-creating row (no handle yet) has nothing to stop. */}
      {agent.delegationId && agent.kind === "active" ? (
        <SubagentStopButton
          delegationId={agent.delegationId}
          running={!agent.creating}
          name={agent.role || title}
          compact
        />
      ) : null}
    </div>
  );
});

/**
 * One clock for every row, running only while the rows are visible.
 *
 * The rows share a tick instead of each owning an interval, and the interval
 * exists only while the dock is expanded with work to show — while collapsed
 * the summary consumes no time value and the row durations sit behind the
 * clipped, aria-hidden content, so ticking there only re-rendered hidden
 * rows once a second. The interval belongs to this dock rather than the
 * composer's module tree — the composer itself never polls.
 *
 * Activation captures the fresh tick during render: the render-phase
 * adjustment below re-renders this component before anything commits,
 * so the first visible frame after a long idle already states the true
 * elapsed time — never a stale frame — and no layout-effect update
 * schedules a second, prepaint commit for that same frame. The
 * interval itself registers and clears in a layout effect, as it
 * always has, and re-renders the rows once a second; deactivation
 * (or unmount) clears it, so no timer outlives the visible dock.
 */
function useDockClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) setNow(Date.now());
  }
  useLayoutEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/**
 * The elapsed a row states, quantized to the whole second its label
 * shows (`formatToolDuration` floors to seconds). The quantized value
 * is the row's memo key, so a clock advance that lands inside the same
 * stated second — an expansion 500ms after the last tick, say — changes
 * no prop and re-executes no row (and none of its metrics formatting),
 * while the row's own start keeps the second boundary exactly where
 * the unquantized label put it.
 */
function displayedElapsed(
  agent: DockSubagent,
  now: number,
): number | undefined {
  const elapsed = dockSubagentDuration(agent, now);
  return elapsed === undefined ? undefined : Math.floor(elapsed / 1000) * 1000;
}
