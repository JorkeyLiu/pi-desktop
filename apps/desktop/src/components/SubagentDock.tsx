import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui";
import { IconBot, IconChevronDown, IconChevronUp } from "./icons";
import { SubagentStopButton } from "../features/chat/transcript/SubagentStopButton";
import { formatToolDuration } from "../lib/tool-display";
import {
  dockChildrenOf,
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
  const { t } = useTranslation();
  const agents = useSubagentDock(sessionId);
  const [expanded, toggleExpanded] = useSubagentDockExpansion(sessionId);
  const now = useDockClock(agents.length > 0);
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const openSubagentTab = useAppStore((state) => state.openSubagentTab);
  // Branch collapse is dock-local view state: ancestors stay visible (and
  // expanded by default) while any descendant is active — the model only
  // retains them then — and the reader may fold a branch without losing
  // the ancestor row itself, which keeps its active-below count.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { setCollapsed(new Set()); }, [sessionId]);
  if (agents.length === 0) return null;
  const activeCount = dockSummaryCount(agents);
  const head = agents.find((agent) => agent.kind === "active") ?? agents[0]!;
  const headTitle = head.title || t("chat.subagentUnnamed");
  const summary = t("chat.subagentDock.summary", {
    count: activeCount,
    title: headTitle,
  });
  const hiddenKeys = new Set<string>();
  for (const agent of agents) {
    if (!agent.delegationId || !collapsed.has(agent.delegationId)) continue;
    const stack = dockChildrenOf(agents, agent.delegationId);
    while (stack.length) {
      const child = stack.pop()!;
      if (hiddenKeys.has(child.key)) continue;
      hiddenKeys.add(child.key);
      if (child.delegationId) stack.push(...dockChildrenOf(agents, child.delegationId));
    }
  }
  const visibleAgents = agents.filter((agent) => !hiddenKeys.has(agent.key));
  const toggleBranch = (delegationId: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(delegationId)) next.delete(delegationId); else next.add(delegationId);
      return next;
    });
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
                now={now}
                canOpen={localToolsAllowed}
                hasChildren={agent.delegationId ? dockChildrenOf(agents, agent.delegationId).length > 0 : false}
                collapsed={agent.delegationId ? collapsed.has(agent.delegationId) : false}
                onToggleBranch={agent.delegationId ? () => toggleBranch(agent.delegationId!) : undefined}
                onOpen={() => {
                  if (!agent.delegationId) return;
                  openSubagentTab(
                    agent.delegationId,
                    agent.title || undefined,
                  );
                }}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function SubagentDockRow({
  agent,
  now,
  canOpen,
  onOpen,
  hasChildren = false,
  collapsed = false,
  onToggleBranch,
}: {
  agent: DockSubagent;
  now: number;
  canOpen: boolean;
  onOpen: () => void;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleBranch?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const title = agent.title || t("chat.subagentUnnamed");
  const status = agent.creating
    ? t("chat.subagentCreating")
    : agent.kind === "ancestor"
      ? t(`chat.subagentStatus.${agent.outcome ?? "running"}`, { defaultValue: t("chat.subagentDock.waitingOnSubagents") })
      : t("chat.subagentStatus.running");
  const elapsed = dockSubagentDuration(agent, now);
  const duration =
    elapsed !== undefined
      ? formatToolDuration(elapsed / 1000)
      : "";
  // The same presenter the child card uses: the row cannot state a different
  // figure, in a different order, than the card for the same child does. All
  // four figures are always stated — a reported zero as a zero, an unreported
  // figure as the labelled dash — so the row keeps one height whether or not
  // the child has reported yet.
  const metricsParts = subagentMetricsParts(agent.metrics, t, i18n.language);
  const metricsLine = joinSubagentInfo(metricsParts);
  const detail = joinSubagentInfo([
    title,
    agent.role,
    ...metricsParts,
    ...subagentStateParts({ status, duration }),
  ]);
  // Before the Task handle lands there is no delegation id: the row is real
  // work but neither action can target it yet.
  const actionable = Boolean(agent.delegationId);
  return (
    <div className="subagent-dock-row" role="listitem" title={detail} data-depth={agent.depth} data-kind={agent.kind} data-dock-row-key={agent.key}>
      {hasChildren && onToggleBranch ? (
        <Button
          type="button"
          variant="ghost"
          className="subagent-dock-branch-toggle"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "chat.subagentDock.expandBranch" : "chat.subagentDock.collapseBranch", { title })}
          onClick={onToggleBranch}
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
        onClick={onOpen}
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
}

/**
 * One clock for every row while at least one child is running.
 *
 * The rows share a tick instead of each owning an interval, the interval
 * exists only while the dock has work, and it belongs to this dock rather
 * than the composer's module tree — the composer itself never polls.
 */
function useDockClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}
