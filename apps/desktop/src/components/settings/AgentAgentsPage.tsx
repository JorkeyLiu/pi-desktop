import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  agentToolsLabel,
  isAgentEnabled,
  type AgentCatalog,
  type AgentCreateInput,
  type AgentDefinition,
  type AppSettings,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { agentDisplayName } from "../../lib/agent-display";
import { useAppStore } from "../../stores/app-store";
import { useHostCollection } from "../../hooks/use-host-collection";
import { createSerializedSaver, mergeSettingsPatch } from "../../lib/subagent-settings-save";
import { SubagentWakeSettings } from "./SubagentWakeSettings";
import { SubagentSelfHandoffSettings } from "./SubagentSelfHandoffSettings";
import { MainSelfHandoffSettings } from "./MainSelfHandoffSettings";
import { SubagentContinueOnTextSettings } from "./SubagentContinueOnTextSettings";
import {
  AgentCapabilityPage,
  AgentProjectPicker,
  CapabilityButton,
  CapabilityEmpty,
  CapabilityGroupHeader,
  CapabilityPanel,
  CapabilityRow,
  CapabilityRowMenu,
  CapabilityToggle,
  CapabilityToolbar,
  matchesCapabilitySearch,
  projectDisplayName,
  useAgentProjects,
  useArmedDelete,
  type CapabilityMenuItem,
} from "./AgentCapabilityLayout";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { AgentEditorSheet } from "./AgentEditorSheet";
import {
  agentWriteInput,
  draftFromAgent,
  emptyAgentDraft,
  isAgentIdTaken,
  type AgentDraft,
} from "./agent-draft";
import {
  agentEnabledQuery,
  agentProvenanceAfterToggle,
  isAgentOverridden,
} from "./agent-management-model";
import { agentErrorMessage, agentMessageOf } from "./agent-errors";
import {
  agentsById,
  hasDanglingParent,
  isAvailableAgent,
  organizationIssues,
  parentChoicesFor,
  withParentChoice,
  type AgentOrganizationIssue as OrgIssue,
} from "./agent-organization-model";
import {
  IconArrowUpDown,
  IconBot,
  IconFolderOpen,
  IconCopy,
  IconPencil,
  IconPlus,
  IconTrash,
} from "../icons";
import { TooltipButton } from "../ui";

const EMPTY_CATALOG: AgentCatalog = {
  agents: [],
  organization: { parents: {} },
  diagnostics: [],
};

/** One open create/edit session; destination captured at open (see primary page history). */
type EditorState = {
  draft: AgentDraft;
  editing: AgentDefinition | null;
  projectPath: string | null;
  token: number;
};

function scopeBadgeKey(scope: AgentDefinition["scope"]): string {
  if (scope === "global") return "primaryAgent.scopeGlobal";
  if (scope === "project") return "primaryAgent.scopeProject";
  return "primaryAgent.scopeBuiltin";
}

const rowKey = (level: "global" | "project", id: string) => `${level}:${id}`;

/**
 * Settings > Agent: the single unified agent page.
 *
 * Every enabled agent is directly startable regardless of organization;
 * the organization (one global child -> parent map, edited in the section
 * below the definitions) only governs delegation reachability. Project
 * views toggle enable overrides per project (the Primary seam) and never
 * rewrite the organization: disabling an intermediate greys its subtree's
 * chain in this view but leaves the stored map intact.
 */
export function AgentAgentsPage() {
  const { t } = useTranslation();
  const agentLabel = (agent: AgentDefinition) => agentDisplayName(agent, t);
  const showToast = useAppStore((state) => state.showToast);
  const { selectedProjectPath, setSelectedProjectPath, options } = useAgentProjects();
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [moveDestinationFor, setMoveDestinationFor] = useState<AgentDefinition | null>(null);
  const [moveProjectChoice, setMoveProjectChoice] = useState("");
  const [orgDraft, setOrgDraft] = useState<Record<string, string> | null>(null);
  const [orgSaving, setOrgSaving] = useState(false);
  const { armed, setArmed } = useArmedDelete();
  const readToken = useRef(0);

  // Global execution policies (wakeup / self-handoff / continue-on-text) are
  // app settings, not per-agent definition fields; they keep the former
  // Subagents page section at the top of this unified page.
  const settings = useAppStore((state) => state.settings);
  const refreshProviders = useAppStore((state) => state.refreshProviders);
  const settingsSaveQueue = useRef(createSerializedSaver());
  const saveSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      await settingsSaveQueue.current.enqueue(async () => {
        const current = useAppStore.getState().settings;
        if (!current) return;
        const nextSettings = mergeSettingsPatch(current, patch);
        await api.setSettings(nextSettings);
        useAppStore.setState({ settings: nextSettings });
        await refreshProviders().catch(() => undefined);
      });
    },
    [refreshProviders],
  );

  const projectAvailable = selectedProjectPath !== null;

  const reportError = useCallback(
    (error: unknown) => {
      showToast(agentErrorMessage(error, t), { variant: "error" });
    },
    [showToast, t],
  );

  const fetchCatalog = useCallback(async (): Promise<AgentCatalog> => {
    const catalog = await api.agentCatalog({ projectPath: selectedProjectPath ?? null });
    return {
      agents: catalog.agents ?? [],
      organization: catalog.organization ?? { parents: {} },
      diagnostics: catalog.diagnostics ?? [],
    };
  }, [selectedProjectPath]);

  const {
    data: { agents, organization, diagnostics },
    loading,
    setData,
    refreshing,
    reload: load,
  } = useHostCollection(fetchCatalog, EMPTY_CATALOG, reportError);

  useEffect(() => api.onAgentDefinitionChanged(() => void load()), [load]);

  const byId = useMemo(() => agentsById(agents), [agents]);
  const visible = useMemo(
    () =>
      agents.filter((agent) =>
        matchesCapabilitySearch(
          search,
          agentLabel(agent),
          agent.id,
          agent.description,
          organization.parents[agent.id],
        ),
      ),
    // agentLabel closes over t; search filter is intentionally label-based.
    [search, agents, organization],
  );
  const builtin = useMemo(() => visible.filter((a) => a.scope === "builtin"), [visible]);
  const global = useMemo(() => visible.filter((a) => a.scope === "global"), [visible]);
  const project = useMemo(() => visible.filter((a) => a.scope === "project"), [visible]);
  const ownedIds = useMemo(
    () => new Set(agents.filter((a) => a.scope !== "builtin").map((a) => a.id)),
    [agents],
  );
  const searching = Boolean(search.trim());
  const noMatches = searching && visible.length === 0;

  const projectName = useMemo(
    () =>
      options.find((p) => p.path === selectedProjectPath)?.name ??
      (selectedProjectPath ? projectDisplayName(selectedProjectPath) : undefined),
    [options, selectedProjectPath],
  );

  const openCreate = () => {
    const projectPath = projectAvailable ? selectedProjectPath : null;
    setInlineError(null);
    setEditor({
      draft: emptyAgentDraft(projectPath ? "project" : "global"),
      editing: null,
      projectPath,
      token: ++readToken.current,
    });
  };

  // Copying a builtin opens a blank create editor prefilled from its
  // definition (the id is cleared: the user names their own copy). Shown
  // only while no user definition already covers that id.
  const copyBuiltin = (agent: AgentDefinition) => {
    const projectPath = projectAvailable ? selectedProjectPath : null;
    setInlineError(null);
    setEditor({
      draft: {
        ...draftFromAgent(agent),
        id: "",
        scope: projectPath ? "project" : "global",
      },
      editing: null,
      projectPath,
      token: ++readToken.current,
    });
  };

  const openEdit = async (agent: AgentDefinition) => {
    const projectPath = agent.scope === "project" ? selectedProjectPath : null;
    const token = ++readToken.current;
    setInlineError(null);
    setBusyId(agent.id);
    try {
      const result = await api.readAgent(agent.id, { projectPath });
      if (token !== readToken.current) return;
      if (!result.agent) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        await load();
        return;
      }
      const full: AgentDefinition = {
        ...result.agent,
        prompt: result.body ?? result.agent.prompt,
      };
      setEditor({ draft: draftFromAgent(full), editing: full, projectPath, token });
    } catch (error) {
      if (token === readToken.current) reportError(error);
    } finally {
      if (token === readToken.current) setBusyId(null);
    }
  };

  const save = async () => {
    if (!editor) return;
    const { draft, editing, projectPath } = editor;
    const fields = agentWriteInput(draft);
    setInlineError(null);
    const scope: "global" | "project" = editing
      ? editing.scope === "project"
        ? "project"
        : "global"
      : draft.scope;
    if (scope === "project" && !projectPath) {
      showToast(t("primaryAgent.errorProjectRequired"), { variant: "error" });
      return;
    }
    if (isAgentIdTaken(fields.id ?? draft.id, agents, scope, editing?.id ?? null)) {
      setInlineError(t("primaryAgent.errorDuplicate", { name: fields.id ?? draft.id }));
      return;
    }
    setSaving(true);
    try {
      const payload = { ...fields, scope, projectPath };
      const result = editing
        ? await api.updateAgent(editing.id, payload)
        : await api.createAgent(payload as AgentCreateInput);
      if (!result.agent) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        await load();
        return;
      }
      const label = fields.name?.trim() || fields.id;
      showToast(
        editing ? t("primaryAgent.saved", { name: label }) : t("primaryAgent.created", { name: label }),
        { variant: "success" },
      );
      await load();
      setEditor(null);
    } catch (error) {
      const message = agentErrorMessage(error, t);
      const text = agentMessageOf(error);
      if (text && /already exists|not usable|id is required|legacy session mode/i.test(text)) {
        setInlineError(message);
      } else {
        reportError(error);
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async (agent: AgentDefinition) => {
    const projectPath = agent.scope === "project" ? selectedProjectPath : null;
    setBusyId(rowKey(agent.scope === "project" ? "project" : "global", agent.id));
    try {
      const result = await api.removeAgent(agent.id, {
        scope: agent.scope === "project" ? "project" : "global",
        projectPath,
      });
      await load();
      if (!result.ok) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        return;
      }
      showToast(t("settings.capabilityDeleted", { name: agentLabel(agent) }), { variant: "success" });
    } catch (error) {
      reportError(error);
    } finally {
      setBusyId(null);
      setArmed(null);
    }
  };

  const patchRow = (
    level: "global" | "project",
    id: string,
    patch: Partial<AgentDefinition>,
  ) => {
    setData((current) => ({
      ...current,
      agents: current.agents.map((agent) =>
        agent.scope === level && agent.id === id ? { ...agent, ...patch } : agent,
      ),
    }));
  };

  const toggle = async (agent: AgentDefinition, level: "global" | "project") => {
    const key = rowKey(level, agent.id);
    if (busyId === key) return;
    const projectPath =
      level === "project" ? (agent.projectPath ?? selectedProjectPath) : selectedProjectPath;
    const enabled = !isAgentEnabled(agent);
    const original = {
      enabled: agent.enabled,
      enabledSource: agent.enabledSource,
      globalEnabled: agent.globalEnabled,
    };
    setBusyId(key);
    patchRow(level, agent.id, agentProvenanceAfterToggle(agent, enabled));
    try {
      await api.setAgentEnabled(agent.id, enabled, agentEnabledQuery(level, projectPath));
      await load();
      showToast(
        t(enabled ? "settings.capabilityEnabled" : "settings.capabilityDisabled", {
          name: agentLabel(agent),
        }),
        { variant: "success" },
      );
    } catch (error) {
      patchRow(level, agent.id, original);
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const reveal = async (agent: AgentDefinition, level: "global" | "project") => {
    try {
      await api.agentReveal(agent.id, {
        scope: level,
        projectPath: level === "project" ? (agent.projectPath ?? selectedProjectPath) : null,
      });
    } catch (error) {
      reportError(error);
    }
  };

  // Builtin rows carry scope "builtin", so the level-keyed patchRow used by
  // user rows would never match them; patch by id within the builtin scope.
  const patchBuiltin = (id: string, patch: Partial<AgentDefinition>) => {
    setData((current) => ({
      ...current,
      agents: current.agents.map((agent) =>
        agent.scope === "builtin" && agent.id === id ? { ...agent, ...patch } : agent,
      ),
    }));
  };

  const toggleBuiltin = async (agent: AgentDefinition) => {
    const key = `builtin:${agent.id}`;
    if (busyId === key) return;
    const enabled = !isAgentEnabled(agent);
    setBusyId(key);
    patchBuiltin(agent.id, { enabled });
    try {
      await api.setAgentEnabled(
        agent.id,
        enabled,
        agentEnabledQuery("global", selectedProjectPath),
      );
      await load();
      showToast(
        t(enabled ? "settings.capabilityEnabled" : "settings.capabilityDisabled", {
          name: agentLabel(agent),
        }),
        { variant: "success" },
      );
    } catch (error) {
      patchBuiltin(agent.id, { enabled: agent.enabled });
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const resetInheritance = async (agent: AgentDefinition) => {
    const projectPath = selectedProjectPath;
    if (!projectPath || !isAgentOverridden(agent)) return;
    const key = rowKey("global", agent.id);
    if (busyId === key) return;
    const original = {
      enabled: agent.enabled,
      enabledSource: agent.enabledSource,
      globalEnabled: agent.globalEnabled,
    };
    setBusyId(key);
    patchRow("global", agent.id, {
      enabled: agent.globalEnabled ?? true,
      enabledSource: "inherited",
    });
    try {
      await api.resetAgentEnabled(agent.id, agentEnabledQuery("global", projectPath));
      await load();
      showToast(t("settings.capabilityInheritanceRestored", { name: agentLabel(agent) }), {
        variant: "success",
      });
    } catch (error) {
      patchRow("global", agent.id, original);
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const moveToProject = async (agent: AgentDefinition, projectPath: string) => {
    const key = rowKey("global", agent.id);
    if (!projectPath || busyId === key) return;
    setBusyId(key);
    try {
      await api.transferAgent({
        id: agent.id,
        from: { level: "global" },
        to: { level: "project", projectPath },
      });
      setMoveDestinationFor(null);
      setMoveProjectChoice("");
      await load();
      const target =
        options.find((p) => p.path === projectPath)?.name ?? projectDisplayName(projectPath);
      showToast(t("settings.capabilityMoved", { name: agentLabel(agent), target }), {
        variant: "success",
      });
    } catch (error) {
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const moveToGlobal = async (agent: AgentDefinition) => {
    const projectPath = agent.projectPath ?? selectedProjectPath;
    if (!projectPath) {
      showToast(t("settings.selectProjectFirst"), { variant: "error" });
      return;
    }
    const key = rowKey("project", agent.id);
    if (busyId === key) return;
    setBusyId(key);
    try {
      await api.transferAgent({
        id: agent.id,
        from: { level: "project", projectPath },
        to: { level: "global" },
      });
      await load();
      showToast(
        t("settings.capabilityMoved", {
          name: agentLabel(agent),
          target: t("primaryAgent.scopeGlobal"),
        }),
        { variant: "success" },
      );
    } catch (error) {
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  // ---- Organization (one global parent map, atomic whole-map save) ----
  const effectiveParents: Record<string, string> = orgDraft ?? organization.parents;
  const orgIssues: OrgIssue[] = useMemo(
    () => organizationIssues(effectiveParents),
    [effectiveParents],
  );
  const orgDirty = JSON.stringify(effectiveParents) !== JSON.stringify(organization.parents);

  const issueText = (issue: OrgIssue): string => {
    if (issue.kind === "cycle") {
      return t("agent.organizationCycle", {
        defaultValue: "Organization cycle: {{path}}",
        path: (issue.cycle ?? []).join(" -> "),
      });
    }
    if (issue.kind === "self-parent") {
      return t("agent.organizationSelfParent", {
        defaultValue: "{{name}} cannot be its own parent",
        name: issue.agentId,
      });
    }
    return t("agent.organizationInvalid", {
      defaultValue: "Organization entry is invalid.",
    });
  };

  const saveOrganization = async () => {
    if (orgIssues.length > 0 || orgSaving) return;
    setOrgSaving(true);
    try {
      await api.agentOrganizationSet({ parents: { ...effectiveParents } });
      setOrgDraft(null);
      showToast(
        t("agent.organizationSaved", { defaultValue: "Organization saved" }),
        { variant: "success" },
      );
      await load();
    } catch (error) {
      reportError(error);
    } finally {
      setOrgSaving(false);
    }
  };

  const phantomChildIds = useMemo(
    () => Object.keys(effectiveParents).filter((id) => !byId.has(id)),
    [effectiveParents, byId],
  );

  const renderRow = (agent: AgentDefinition) => {
    const name = agentLabel(agent);
    const level = agent.scope === "project" ? "project" : "global";
    const key = rowKey(level, agent.id);
    const busy = busyId === key;
    const isArmed = armed === key;
    const overridden =
      level === "global" && selectedProjectPath !== null && isAgentOverridden(agent);
    // Saved organization drives row greying; unsaved draft edits do not.
    const parentId = organization.parents[agent.id];
    const dangling =
      parentId !== undefined &&
      hasDanglingParent(organization, byId, agent.id) &&
      // A defined-but-disabled parent in this project is still dangling here.
      !isAvailableAgent(byId, parentId);
    const parentAgent = parentId ? byId.get(parentId) : undefined;
    const items: CapabilityMenuItem[] = [
      {
        key: "reveal",
        label: t("settings.capabilityReveal"),
        icon: <IconFolderOpen size={14} />,
        onSelect: () => {
          setMenuFor(null);
          void reveal(agent, level);
        },
      },
      level === "global"
        ? {
            key: "move",
            label: t("settings.capabilityMoveToProjectMenu"),
            icon: <IconArrowUpDown size={14} />,
            disabled: options.length === 0,
            onSelect: () => {
              setMenuFor(null);
              setMoveProjectChoice("");
              setMoveDestinationFor(agent);
            },
          }
        : {
            key: "move",
            label: t("settings.capabilityMoveToGlobal"),
            icon: <IconArrowUpDown size={14} />,
            onSelect: () => {
              setMenuFor(null);
              void moveToGlobal(agent);
            },
          },
      {
        key: "remove",
        label: isArmed ? t("settings.capabilityRemoveConfirm") : t("settings.delete"),
        icon: <IconTrash size={14} />,
        danger: true,
        onSelect: () => {
          if (isArmed) {
            setMenuFor(null);
            void remove(agent);
          } else {
            setArmed(key);
          }
        },
      },
    ];
    const toolsText = agent.tools === "*" ? "*" : agentToolsLabel(agent);
    return (
      <CapabilityRow
        key={key}
        testId={`agent-row-${agent.id}`}
        className={dangling ? "is-dangling" : undefined}
        glyph={<IconBot size={16} />}
        name={name}
        off={!isAgentEnabled(agent)}
        menuOpen={menuFor === key}
        badges={
          <>
            <span className="agent-capability-badge">{t(scopeBadgeKey(agent.scope))}</span>
            {overridden ? (
              <span className="agent-capability-badge">
                {t("settings.capabilityOverriddenForProject")}
              </span>
            ) : level === "global" && selectedProjectPath ? (
              <span className="agent-capability-badge">
                {t("settings.capabilityInheritedFromGlobal")}
              </span>
            ) : null}
            {parentId ? (
              <span className="agent-capability-badge">
                {parentAgent ? agentLabel(parentAgent) : parentId}
              </span>
            ) : null}
          </>
        }
        description={agent.description || t("settings.noCapabilityDescription")}
        meta={
          <>
            {agent.source?.path ? <code>{agent.source.path}</code> : null}
            <span data-testid={`agent-row-tools-${agent.id}`}>{`tools: ${toolsText}`}</span>
            {parentId ? (
              <span>
                {t("agent.organizationParentLabel", {
                  defaultValue: "Parent: {{parent}}",
                  parent: parentAgent ? agentLabel(parentAgent) : parentId,
                })}
                {dangling
                  ? ` · ${t("agent.organizationParentMissing", {
                      defaultValue: "Parent unavailable in this project",
                    })}`
                  : ""}
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            <TooltipButton
              type="button"
              className="settings-icon-button"
              data-testid={`agent-edit-${agent.id}`}
              ariaLabel={t("primaryAgent.edit", { name })}
              tooltip={t("primaryAgent.edit", { name })}
              disabled={busy}
              onClick={() => void openEdit(agent)}
            >
              <IconPencil size={15} />
            </TooltipButton>
            {overridden ? (
              <CapabilityButton
                busy={busy}
                title={t("settings.capabilityRestoreInheritance")}
                onClick={() => void resetInheritance(agent)}
              >
                {t("settings.capabilityRestoreInheritance")}
              </CapabilityButton>
            ) : null}
            <CapabilityRowMenu
              label={t("primaryAgent.rowActions", { name })}
              items={items}
              disabled={busy}
              open={menuFor === key}
              onOpenChange={(open) => {
                setMenuFor(open ? key : null);
                if (!open) setArmed(null);
              }}
            />
            <CapabilityToggle
              checked={isAgentEnabled(agent)}
              busy={busy}
              label={t("settings.toggleCapability", { name })}
              onChange={() => void toggle(agent, level)}
            />
          </>
        }
      />
    );
  };

  const renderBuiltin = (agent: AgentDefinition) => {
    const parentId = organization.parents[agent.id];
    const parentAgent = parentId ? byId.get(parentId) : undefined;
    const dangling = parentId !== undefined && !isAvailableAgent(byId, parentId);
    return (
      <CapabilityRow
        key={`builtin:${agent.id}`}
        testId={`agent-row-${agent.id}`}
        className={dangling ? "is-dangling" : undefined}
        glyph={<IconBot size={16} />}
        name={agentLabel(agent)}
        badges={
          <>
            <span className="agent-capability-badge">{t(scopeBadgeKey(agent.scope))}</span>
            {parentId ? (
              <span className="agent-capability-badge">
                {parentAgent ? agentLabel(parentAgent) : parentId}
              </span>
            ) : null}
          </>
        }
        description={agent.description || t("settings.noCapabilityDescription")}
        meta={
          <>
            <span data-testid={`agent-row-tools-${agent.id}`}>
              {`tools: ${agent.tools === "*" ? "*" : agentToolsLabel(agent)}`}
            </span>
            {parentId ? (
              <span>
                {t("agent.organizationParentLabel", {
                  defaultValue: "Parent: {{parent}}",
                  parent: parentAgent ? agentLabel(parentAgent) : parentId,
                })}
                {dangling
                  ? ` · ${t("agent.organizationParentMissing", {
                      defaultValue: "Parent unavailable in this project",
                    })}`
                  : ""}
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            {!ownedIds.has(agent.id) ? (
              <TooltipButton
                type="button"
                className="settings-icon-button"
                data-testid={`agent-copy-${agent.id}`}
                ariaLabel={t("extensions.subagents.copy")}
                tooltip={t("extensions.subagents.copy")}
                onClick={() => copyBuiltin(agent)}
              >
                <IconCopy size={15} />
              </TooltipButton>
            ) : null}
            <CapabilityToggle
              checked={isAgentEnabled(agent)}
              busy={busyId === `builtin:${agent.id}`}
              label={t("settings.toggleCapability", { name: agentLabel(agent) })}
              onChange={() => void toggleBuiltin(agent)}
            />
          </>
        }
      />
    );
  };

  const addButton = (
    <CapabilityButton variant="primary" onClick={openCreate}>
      <span data-testid="agent-add-button">
        <IconPlus size={14} /> {t("primaryAgent.add")}
      </span>
    </CapabilityButton>
  );

  return (
    <AgentCapabilityPage className="agent-agents-page">
      <section
        className="settings-subsection"
        aria-labelledby="main-self-handoff-heading"
        data-testid="main-self-handoff-section"
      >
        <h2 id="main-self-handoff-heading" className="settings-subsection-title">
          {t("settings.mainSelfHandoffTitle")}
        </h2>
        <div className="subagent-execution-rows">
          {settings ? (
            <MainSelfHandoffSettings
              settings={settings}
              saveSettings={saveSettings}
            />
          ) : null}
        </div>
      </section>

      <section
        className="settings-subsection"
        aria-labelledby="subagent-execution-heading"
        data-testid="agent-execution-section"
      >
        <h2 id="subagent-execution-heading" className="settings-subsection-title">
          {t("settings.subagentExecutionTitle")}
        </h2>
        <div className="subagent-execution-rows">
          {settings ? (
            <>
              <SubagentWakeSettings settings={settings} saveSettings={saveSettings} />
              <SubagentSelfHandoffSettings
                settings={settings}
                saveSettings={saveSettings}
              />
              <SubagentContinueOnTextSettings
                settings={settings}
                saveSettings={saveSettings}
              />
            </>
          ) : null}
        </div>
      </section>

      <section className="settings-subsection" aria-labelledby="agent-list-heading">
        <h2 id="agent-list-heading" className="settings-subsection-title">
          {t("primaryAgent.title")}
        </h2>
        <p className="agent-capability-scope-note">{t("primaryAgent.description")}</p>
        <CapabilityToolbar
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder={t("primaryAgent.searchPlaceholder")}
          projectPicker={
            <AgentProjectPicker
              value={selectedProjectPath}
              options={options}
              label={t("primaryAgent.projectPicker")}
              disabled={editor !== null || moveDestinationFor !== null}
              onChange={setSelectedProjectPath}
            />
          }
          actions={addButton}
        />
        {moveDestinationFor ? (
          <section
            className="settings-card-block"
            role="dialog"
            aria-modal={false}
            aria-labelledby="agent-move-title"
          >
            <div className="settings-card-heading-line">
              <h3 id="agent-move-title" className="settings-card-heading">
                {t("settings.capabilityMoveTitle", { name: agentLabel(moveDestinationFor) })}
              </h3>
            </div>
            <div className="agent-capability-move-picker">
              <SettingsMenuSelect
                label={t("settings.capabilityMoveDestinationLabel")}
                value={moveProjectChoice}
                onChange={setMoveProjectChoice}
                options={options.map((p) => ({ id: p.path, label: p.name }))}
              />
              <CapabilityButton
                variant="primary"
                disabled={
                  !moveProjectChoice || busyId === rowKey("global", moveDestinationFor.id)
                }
                busy={busyId === rowKey("global", moveDestinationFor.id)}
                onClick={() => void moveToProject(moveDestinationFor, moveProjectChoice)}
              >
                {t("settings.capabilityMoveConfirm")}
              </CapabilityButton>
              <CapabilityButton
                onClick={() => {
                  setMoveDestinationFor(null);
                  setMoveProjectChoice("");
                }}
              >
                {t("common.cancel")}
              </CapabilityButton>
            </div>
          </section>
        ) : null}
        <CapabilityPanel
          loading={loading}
          refreshing={refreshing}
          loadingLabel={t("settings.loadingCapabilities")}
        >
          {diagnostics.length > 0 ? (
            <p
              className="agent-capability-scope-note"
              title={diagnostics
                .map((entry) => `${entry.path ?? entry.agentId ?? ""}: ${entry.message}`)
                .join("\n")}
            >
              {t("primaryAgent.diagnosticsNote", { count: diagnostics.length })}
            </p>
          ) : null}
          {noMatches ? (
            <CapabilityEmpty message={t("settings.capabilityNoMatches")} icon={<IconBot size={18} />} />
          ) : (
            <>
              {builtin.length > 0 ? (
                <>
                  <CapabilityGroupHeader
                    label={t("primaryAgent.scopeBuiltin")}
                    count={builtin.length}
                  />
                  {builtin.map(renderBuiltin)}
                </>
              ) : null}
              <CapabilityGroupHeader label={t("primaryAgent.scopeGlobal")} count={global.length} />
              {global.length === 0 && !searching ? (
                <CapabilityEmpty
                  message={t("primaryAgent.empty")}
                  icon={<IconBot size={18} />}
                  action={addButton}
                />
              ) : (
                global.map(renderRow)
              )}
              {selectedProjectPath ? (
                <>
                  <CapabilityGroupHeader
                    label={t("primaryAgent.scopeProject")}
                    path={projectName ?? projectDisplayName(selectedProjectPath)}
                    count={project.length}
                  />
                  {project.length === 0 && !searching ? (
                    <CapabilityEmpty
                      message={t("primaryAgent.empty")}
                      icon={<IconBot size={18} />}
                      action={addButton}
                    />
                  ) : (
                    project.map(renderRow)
                  )}
                </>
              ) : (
                <p className="agent-capability-scope-note">{t("primaryAgent.noProjectNote")}</p>
              )}
            </>
          )}
        </CapabilityPanel>
      </section>

      <section
        className="settings-subsection"
        aria-labelledby="agent-organization-heading"
        data-testid="agent-organization-section"
      >
        <h2 id="agent-organization-heading" className="settings-subsection-title">
          {t("agent.organizationTitle", { defaultValue: "Organization" })}
        </h2>
        <p className="agent-capability-scope-note">
          {t("agent.organizationHint", {
            defaultValue:
              "Each agent has at most one direct parent. Agents without a parent are roots and can be started directly, like every enabled agent.",
          })}
        </p>
        <CapabilityPanel loading={false} loadingLabel={t("settings.loadingCapabilities")}>
          {agents.map((agent) => {
            const currentParent = effectiveParents[agent.id] ?? "";
            const choices = parentChoicesFor(agents, agent.id);
            const seen = new Set(choices.map((c) => c.id));
            const optionsToShow = [
              {
                id: "",
                label: t("agent.organizationRoot", { defaultValue: "No parent (root)" }),
              },
              ...choices.map((choice) => ({
                id: choice.id,
                label: isAgentEnabled(choice)
                  ? agentLabel(choice)
                  : `${agentLabel(choice)} (${t("settings.capabilityDisabled", {
                      defaultValue: "Disabled",
                      name: agentLabel(choice),
                    })})`,
              })),
              ...(currentParent && !seen.has(currentParent)
                ? [{ id: currentParent, label: currentParent }]
                : []),
            ];
            return (
              <div
                key={agent.id}
                className="agent-capability-row"
                data-org-child={agent.id}
              >
                <span className="agent-capability-glyph" aria-hidden="true">
                  <IconBot size={16} />
                </span>
                <div className="agent-capability-copy">
                  <div className="agent-capability-row-title">
                    <span className="agent-capability-name">{agentLabel(agent)}</span>
                    <span className="agent-capability-badge">{agent.id}</span>
                  </div>
                  <div data-testid={`agent-org-parent-${agent.id}`}>
                    <SettingsMenuSelect
                      label={t("agent.organizationParentFor", {
                        defaultValue: "Direct parent of {{name}}",
                        name: agentLabel(agent),
                      })}
                      value={currentParent}
                      onChange={(parentId) =>
                        setOrgDraft((draft) =>
                          withParentChoice(draft ?? organization.parents, agent.id, parentId),
                        )
                      }
                      options={optionsToShow}
                    />
                  </div>
                </div>
              </div>
            );
          })}
          {phantomChildIds.map((childId) => (
            <div
              key={`phantom:${childId}`}
              className="agent-capability-row is-dangling"
              data-testid={`agent-org-phantom-${childId}`}
            >
              <span className="agent-capability-glyph" aria-hidden="true">
                <IconBot size={16} />
              </span>
              <div className="agent-capability-copy">
                <div className="agent-capability-row-title">
                  <span className="agent-capability-name">{childId}</span>
                  <span className="agent-capability-badge">
                    {t("agent.organizationParentMissing", {
                      defaultValue: "Parent unavailable in this project",
                    })}
                  </span>
                </div>
                <p className="agent-capability-description">
                  {t("agent.organizationGone", {
                    defaultValue: "This agent is not in the catalog. Its parent entry is kept until it returns.",
                  })}{" "}
                  <code>{effectiveParents[childId]}</code>
                </p>
              </div>
            </div>
          ))}
        </CapabilityPanel>
        {orgIssues.length > 0 ? (
          <div role="alert" data-testid="agent-org-issues">
            {orgIssues.map((issue, index) => (
              <p key={`${issue.kind}-${issue.agentId}-${index}`} className="ext-sheet-error">
                {issueText(issue)}
              </p>
            ))}
          </div>
        ) : null}
        <div className="agent-capability-toolbar-actions">
          <CapabilityButton
            onClick={() => setOrgDraft(null)}
            disabled={!orgDirty || orgSaving}
          >
            <span data-testid="agent-org-cancel">{t("common.cancel")}</span>
          </CapabilityButton>
          <CapabilityButton
            variant="primary"
            disabled={!orgDirty || orgIssues.length > 0 || orgSaving}
            busy={orgSaving}
            onClick={() => void saveOrganization()}
          >
            <span data-testid="agent-org-save">
              {orgSaving
                ? t("common.saving")
                : t("agent.organizationSave", { defaultValue: "Save organization" })}
            </span>
          </CapabilityButton>
        </div>
      </section>

      {editor ? (
        <AgentEditorSheet
          draft={editor.draft}
          setDraft={(draft) =>
            setEditor((current) => (current ? { ...current, draft } : current))
          }
          editing={editor.editing}
          saving={saving}
          projectAvailable={projectAvailable}
          inlineError={inlineError}
          onClearInlineError={() => setInlineError(null)}
          onClose={() => {
            if (!saving) {
              readToken.current += 1;
              setInlineError(null);
              setEditor(null);
            }
          }}
          onSave={() => void save()}
          onReveal={
            editor.editing
              ? () =>
                  void reveal(
                    editor.editing!,
                    editor.editing!.scope === "project" ? "project" : "global",
                  )
              : undefined
          }
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
