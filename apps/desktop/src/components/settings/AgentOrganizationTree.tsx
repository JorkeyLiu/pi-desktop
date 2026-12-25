import { useMemo, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { isAgentEnabled, type AgentDefinition } from "@pi-desktop/shared";
import {
  buildOrganizationTree,
  canDropAgentOn,
  type OrganizationTreeNode,
} from "./agent-organization-model";
import { IconBot, IconChevronDown, IconChevronRight, IconX } from "../icons";
import { TooltipButton, cx } from "../ui";

const ORG_DRAG_MIME = "application/x-pi-agent-id";
const ROOT_DROP_ID = "";

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button"));
}

/**
 * Classic cardless file-tree organization editor for the Agents settings page.
 *
 * Every enabled agent remains directly startable regardless of position; this
 * tree edits only the single global `child -> parent` delegation map in draft
 * state. Nodes render as flat rows connected by orthogonal `├─` / `└─` branch
 * lines (no cards, no per-row dropdowns). Dragging a node onto another nests
 * it underneath (blocking self-drops and cycle-forming drops visually);
 * dragging onto the root drop bar — or clicking the hover detach button on a
 * child — moves it back to top level.
 */
export function AgentOrganizationTree({
  agents,
  parents,
  disabled,
  agentLabel,
  onChangeParent,
}: {
  agents: readonly AgentDefinition[];
  parents: Readonly<Record<string, string>>;
  disabled?: boolean;
  agentLabel: (agent: AgentDefinition) => string;
  onChangeParent: (childId: string, parentId: string) => void;
}) {
  const { t } = useTranslation();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const { roots, phantomChildIds } = useMemo(
    () => buildOrganizationTree(agents, parents),
    [agents, parents],
  );

  const clearDrag = () => {
    setDraggingId(null);
    setDropTargetId(null);
  };

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandNode = (id: string) => {
    setCollapsedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const handleDragStart = (event: DragEvent<HTMLDivElement>, id: string) => {
    if (disabled || isInteractiveTarget(event.target)) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(ORG_DRAG_MIME, id);
    event.dataTransfer.setData("text/plain", id);
    setDraggingId(id);
    setDropTargetId(null);
  };

  const handleNodeDragOver = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    if (disabled || !draggingId) return;
    event.preventDefault();
    event.stopPropagation();
    const valid = canDropAgentOn(parents, draggingId, targetId);
    event.dataTransfer.dropEffect = valid ? "move" : "none";
    if (dropTargetId !== targetId) setDropTargetId(targetId);
  };

  const handleNodeDragLeave = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDropTargetId((current) => (current === targetId ? null : current));
    }
  };

  const handleNodeDrop = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    const sourceId = draggingId || event.dataTransfer.getData(ORG_DRAG_MIME);
    clearDrag();
    if (disabled || !sourceId) return;
    event.preventDefault();
    event.stopPropagation();
    if (!canDropAgentOn(parents, sourceId, targetId)) return;
    if (targetId !== "" && parents[sourceId] === targetId) return;
    if (targetId !== "") expandNode(targetId);
    onChangeParent(sourceId, targetId);
  };

  const canDropToRoot = Boolean(
    draggingId && canDropAgentOn(parents, draggingId, ROOT_DROP_ID),
  );
  const rootDropActive = dropTargetId === ROOT_DROP_ID && canDropToRoot;

  const renderNode = (node: OrganizationTreeNode, depth: number) => {
    const { agent, children, dangling, inCycle } = node;
    const label = agentLabel(agent);
    const hasChildren = children.length > 0;
    const collapsed = hasChildren && collapsedIds.has(agent.id);
    const hasParent = Boolean(parents[agent.id]);
    const isDragging = draggingId === agent.id;
    const isHoveredTarget = dropTargetId === agent.id && draggingId !== null;
    const validTarget =
      isHoveredTarget && draggingId !== null && canDropAgentOn(parents, draggingId, agent.id);
    const invalidTarget =
      isHoveredTarget && draggingId !== null && !validTarget && draggingId !== agent.id;
    const isSameParent =
      validTarget && draggingId !== null && parents[draggingId] === agent.id;
    const enabled = isAgentEnabled(agent);
    const disabledLabel = t("agent.organizationDisabled", { defaultValue: "Disabled" });

    return (
      <li
        key={agent.id}
        className={cx("agent-org-ft-item", depth > 0 && "is-nested")}
        role="treeitem"
        aria-expanded={hasChildren ? !collapsed : undefined}
      >
        <div
          className={cx(
            "agent-org-ft-row",
            !enabled && "is-off",
            dangling && "is-dangling",
            inCycle && "is-cycle",
            isDragging && "is-dragging",
            validTarget && !isSameParent && "is-drop-target",
            invalidTarget && "is-drop-invalid",
          )}
          data-org-child={agent.id}
          data-testid={`agent-org-node-${agent.id}`}
          title={`${label} (${agent.id})`}
          draggable={!disabled}
          onDragStart={(event) => handleDragStart(event, agent.id)}
          onDragEnd={clearDrag}
          onDragOver={(event) => handleNodeDragOver(event, agent.id)}
          onDragLeave={(event) => handleNodeDragLeave(event, agent.id)}
          onDrop={(event) => handleNodeDrop(event, agent.id)}
        >
          {hasChildren ? (
            <button
              type="button"
              className="agent-org-ft-toggle"
              aria-label={t(
                collapsed ? "agent.organizationExpand" : "agent.organizationCollapse",
                {
                  defaultValue: collapsed ? "Expand {{name}}" : "Collapse {{name}}",
                  name: label,
                },
              )}
              onClick={() => toggleCollapse(agent.id)}
            >
              {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
            </button>
          ) : (
            <span className="agent-org-ft-toggle-spacer" aria-hidden="true" />
          )}
          <span className="agent-org-ft-glyph" aria-hidden="true">
            <IconBot size={14} />
          </span>
          <span className="agent-org-ft-name">{label}</span>
          {!enabled ? (
            <span className="agent-org-ft-status">{disabledLabel}</span>
          ) : dangling ? (
            <span className="agent-org-ft-status is-warning">
              {t("agent.organizationParentMissing", {
                defaultValue: "Parent unavailable in this project",
              })}
            </span>
          ) : null}
          {hasParent && !disabled ? (
            <TooltipButton
              type="button"
              className="agent-org-ft-detach"
              ariaLabel={t("agent.organizationRoot", {
                defaultValue: "No parent (root)",
              })}
              tooltip={t("agent.organizationRoot", {
                defaultValue: "No parent (root)",
              })}
              onClick={() => onChangeParent(agent.id, "")}
            >
              <IconX size={12} />
            </TooltipButton>
          ) : null}
        </div>
        {hasChildren && !collapsed ? (
          <ul className="agent-org-ft-children" role="group">
            {children.map((child) => renderNode(child, depth + 1))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <div
      className={cx("agent-org-ft", draggingId && "is-dragging-any")}
      role="tree"
      aria-label={t("agent.organizationTitle", { defaultValue: "Organization" })}
    >
      <ul className="agent-org-ft-list" role="group">
        {roots.map((root) => renderNode(root, 0))}
      </ul>
      <div
        className={cx(
          "agent-org-root-drop",
          canDropToRoot && "is-available",
          rootDropActive && "is-drop-target",
        )}
        data-testid="agent-org-root-drop"
        aria-hidden={!canDropToRoot}
        onDragOver={(event) => handleNodeDragOver(event, ROOT_DROP_ID)}
        onDragLeave={(event) => handleNodeDragLeave(event, ROOT_DROP_ID)}
        onDrop={(event) => handleNodeDrop(event, ROOT_DROP_ID)}
      >
        {t("agent.organizationRootDrop", {
          defaultValue: "Drop here to make top-level (root)",
        })}
      </div>
      {phantomChildIds.length > 0 ? (
        <div className="agent-org-phantoms">
          {phantomChildIds.map((childId) => (
            <div
              key={`phantom:${childId}`}
              className="agent-org-ft-row is-dangling"
              data-testid={`agent-org-phantom-${childId}`}
            >
              <span className="agent-org-ft-toggle-spacer" aria-hidden="true" />
              <span className="agent-org-ft-glyph" aria-hidden="true">
                <IconBot size={14} />
              </span>
              <span className="agent-org-ft-name">{childId}</span>
              <span className="agent-org-ft-status is-warning">
                {t("agent.organizationParentMissing", {
                  defaultValue: "Parent unavailable in this project",
                })}
              </span>
              <code className="agent-org-phantom-parent" title={parents[childId]}>
                {parents[childId]}
              </code>
              <TooltipButton
                type="button"
                className="settings-icon-button"
                ariaLabel={t("agent.organizationRoot", {
                  defaultValue: "No parent (root)",
                })}
                tooltip={t("agent.organizationRoot", {
                  defaultValue: "No parent (root)",
                })}
                disabled={disabled}
                onClick={() => onChangeParent(childId, "")}
              >
                <IconX size={12} />
              </TooltipButton>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
