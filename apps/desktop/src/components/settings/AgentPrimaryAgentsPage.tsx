import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  isPrimaryAgentEnabled,
  type PrimaryAgentCatalog,
  type PrimaryAgentDefinition,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { primaryAgentDisplayName } from "../../lib/primary-agent-display";
import { useAppStore } from "../../stores/app-store";
import { useHostCollection } from "../../hooks/use-host-collection";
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
import { PrimaryAgentEditorSheet } from "./PrimaryAgentEditorSheet";
import {
  draftFromPrimaryAgent,
  emptyPrimaryAgentDraft,
  isPrimaryAgentIdTaken,
  primaryAgentWriteInput,
  type PrimaryAgentDraft,
} from "./primary-agent-draft";
import {
  isPrimaryAgentOverridden,
  primaryAgentEnabledQuery,
  primaryAgentProvenanceAfterToggle,
} from "./primary-agent-management-model";
import { messageOf, primaryAgentErrorMessage } from "./primary-agent-errors";
import {
  IconArrowUpDown,
  IconBot,
  IconFolderOpen,
  IconPencil,
  IconPlus,
  IconTrash,
} from "../icons";
import { TooltipButton } from "../ui";

const EMPTY_CATALOG: PrimaryAgentCatalog = { agents: [], diagnostics: [] };

/**
 * One open create/edit session.
 *
 * The destination and the project are captured when the sheet opens, not read
 * from page state when it saves: a project switch mid-edit must never retarget
 * the write at the newly selected project. `editing.scope` supplies the stored
 * record's scope, `projectPath` the project that owns it (null for a global
 * record), and `token` retires an async read whose context is gone.
 */
type EditorState = {
  draft: PrimaryAgentDraft;
  editing: PrimaryAgentDefinition | null;
  projectPath: string | null;
  token: number;
};

function scopeBadgeKey(scope: PrimaryAgentDefinition["scope"]): string {
  if (scope === "global") return "primaryAgent.scopeGlobal";
  if (scope === "project") return "primaryAgent.scopeProject";
  return "primaryAgent.scopeBuiltin";
}

const rowKey = (level: "global" | "project", id: string) => `${level}:${id}`;


/**
 * Settings > Agent > Primary agents: the user-owned Markdown persona prompts
 * behind the composer agent selector. Definitions carry only name,
 * description, prompt, and scope — the page never touches model, permission,
 * tools, MCP, or subagent configuration. Project definitions resolve against
 * the selected project; with no project selected the project scope stays
 * visibly unavailable instead of writing somewhere ambiguous.
 */
export function AgentPrimaryAgentsPage() {
  const { t } = useTranslation();
  const agentLabel = (agent: PrimaryAgentDefinition) => primaryAgentDisplayName(agent, t);
  const showToast = useAppStore((state) => state.showToast);
  const { selectedProjectPath, setSelectedProjectPath, options } = useAgentProjects();
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [moveDestinationFor, setMoveDestinationFor] = useState<PrimaryAgentDefinition | null>(
    null,
  );
  const [moveProjectChoice, setMoveProjectChoice] = useState("");
  const { armed, setArmed } = useArmedDelete();
  /** Monotonic guard: only the latest open-editor read may populate the sheet. */
  const readToken = useRef(0);

  const projectAvailable = selectedProjectPath !== null;

  const reportError = useCallback(
    (error: unknown) => {
      showToast(primaryAgentErrorMessage(error, t), { variant: "error" });
    },
    [showToast, t],
  );

  const fetchCatalog = useCallback(async (): Promise<PrimaryAgentCatalog> => {
    // The picker's selection states the scope: `projectPath: null` asks for
    // builtin + global even when this window has a project open. An omitted
    // key would silently resolve against the active workspace root instead.
    const catalog = await api.primaryAgentCatalog({
      projectPath: selectedProjectPath ?? null,
    });
    return { agents: catalog.agents ?? [], diagnostics: catalog.diagnostics ?? [] };
  }, [selectedProjectPath]);

  const {
    data: { agents, diagnostics },
    loading,
    setData,
    refreshing,
    reload: load,
  } = useHostCollection(fetchCatalog, EMPTY_CATALOG, reportError);

  // Definitions change from other surfaces too (composer picker, another
  // settings window); that catalog event refreshes this list without making
  // unrelated capability pages refetch.
  useEffect(() => api.onPrimaryAgentChanged(() => void load()), [load]);

  const visible = useMemo(
    () =>
      agents.filter((agent) =>
        matchesCapabilitySearch(search, agentLabel(agent), agent.id, agent.description),
      ),
    [search, agents],
  );
  const builtin = useMemo(() => visible.filter((agent) => agent.scope === "builtin"), [visible]);
  const global = useMemo(() => visible.filter((agent) => agent.scope === "global"), [visible]);
  const project = useMemo(() => visible.filter((agent) => agent.scope === "project"), [visible]);
  const searching = Boolean(search.trim());
  const noMatches = searching && visible.length === 0;

  const projectName = useMemo(
    () =>
      options.find((project) => project.path === selectedProjectPath)?.name ??
      (selectedProjectPath ? projectDisplayName(selectedProjectPath) : undefined),
    [options, selectedProjectPath],
  );

  const openCreate = () => {
    const projectPath = projectAvailable ? selectedProjectPath : null;
    setInlineError(null);
    setEditor({
      draft: emptyPrimaryAgentDraft(projectPath ? "project" : "global"),
      editing: null,
      projectPath,
      token: ++readToken.current,
    });
  };

  const openEdit = async (agent: PrimaryAgentDefinition) => {
    const projectPath = agent.scope === "project" ? selectedProjectPath : null;
    const token = ++readToken.current;
    setInlineError(null);
    setBusyId(agent.id);
    try {
      const result = await api.readPrimaryAgent(agent.id, {
        projectPath,
      });
      // The project or the sheet changed while the read was in flight: this
      // answer no longer belongs to the current editing context.
      if (token !== readToken.current) return;
      if (!result.agent) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        await load();
        return;
      }
      setEditor({
        draft: draftFromPrimaryAgent(result.agent),
        editing: result.agent,
        projectPath,
        token,
      });
    } catch (error) {
      if (token === readToken.current) reportError(error);
    } finally {
      if (token === readToken.current) setBusyId(null);
    }
  };

  const save = async () => {
    if (!editor) return;
    const { draft, editing, projectPath } = editor;
    const fields = primaryAgentWriteInput(draft);
    setInlineError(null);
    // The stored record keeps its scope; only create chooses one.
    const scope: "global" | "project" = editing
      ? editing.scope === "project"
        ? "project"
        : "global"
      : draft.scope;
    if (scope === "project" && !projectPath) {
      showToast(t("primaryAgent.errorProjectRequired"), { variant: "error" });
      return;
    }
    if (isPrimaryAgentIdTaken(fields.id, agents, scope, editing?.id ?? null)) {
      // A same-scope duplicate is a field error, not a sheet-closing failure:
      // the user can change the id and save again without losing their draft.
      setInlineError(t("primaryAgent.errorDuplicate", { name: fields.id }));
      return;
    }
    setSaving(true);
    try {
      const payload = { ...fields, scope, projectPath };
      const result = editing
        ? await api.updatePrimaryAgent(editing.id, payload)
        : await api.createPrimaryAgent(payload);
      // A null record means the host wrote nothing (the definition moved or
      // disappeared): that is a failure, never a success toast.
      if (!result.agent) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        await load();
        return;
      }
      const label = fields.name?.trim() || fields.id;
      showToast(
        editing
          ? t("primaryAgent.saved", { name: label })
          : t("primaryAgent.created", { name: label }),
        { variant: "success" },
      );
      await load();
      setEditor(null);
    } catch (error) {
      const message = primaryAgentErrorMessage(error, t);
      const text = messageOf(error);
      if (
        text &&
        /already exists|not usable|id is required|legacy session mode/i.test(text)
      ) {
        setInlineError(message);
      } else {
        reportError(error);
      }
    } finally {
      setSaving(false);
    }
  };

  const reveal = async (agent: PrimaryAgentDefinition) => {
    const projectPath = agent.scope === "project" ? selectedProjectPath : null;
    try {
      await api.revealPrimaryAgent(agent.id, {
        scope: agent.scope === "project" ? "project" : "global",
        projectPath,
      });
    } catch (error) {
      reportError(error);
    }
  };

  const remove = async (agent: PrimaryAgentDefinition) => {
    const projectPath = agent.scope === "project" ? selectedProjectPath : null;
    setBusyId(rowKey(agent.scope === "project" ? "project" : "global", agent.id));
    try {
      const result = await api.removePrimaryAgent(agent.id, {
        scope: agent.scope === "project" ? "project" : "global",
        projectPath,
      });
      await load();
      // The host reports a file it could not delete, or one that was already
      // gone, through `ok`: that must not be announced as a deleted row.
      if (!result.ok) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        return;
      }
      showToast(t("settings.capabilityDeleted", { name: agentLabel(agent) }), {
        variant: "success",
      });
    } catch (error) {
      reportError(error);
    } finally {
      setBusyId(null);
      setArmed(null);
    }
  };

  /** Patch one row after a mutation; the later catalog reload is the truth. */
  const patchRow = (
    level: "global" | "project",
    id: string,
    patch: Partial<PrimaryAgentDefinition>,
  ) => {
    setData((current) => ({
      ...current,
      agents: current.agents.map((agent) =>
        agent.scope === level && agent.id === id ? { ...agent, ...patch } : agent,
      ),
    }));
  };

  /**
   * Availability is capability state, not frontmatter. A global row toggles
   * the global default without a project, and only this project's override
   * when a project context is selected; a project row toggles its own record.
   * The row flips immediately and reverts if the host refuses, so one failed
   * request never blanks or freezes the rest of the list.
   */
  const toggle = async (
    agent: PrimaryAgentDefinition,
    level: "global" | "project",
  ) => {
    const key = rowKey(level, agent.id);
    if (busyId === key) return;
    const projectPath =
      level === "project"
        ? (agent.projectPath ?? selectedProjectPath)
        : selectedProjectPath;
    const enabled = !isPrimaryAgentEnabled(agent);
    const original = {
      enabled: agent.enabled,
      enabledSource: agent.enabledSource,
      globalEnabled: agent.globalEnabled,
    };
    setBusyId(key);
    patchRow(level, agent.id, primaryAgentProvenanceAfterToggle(agent, enabled));
    try {
      await api.setPrimaryAgentEnabled(
        agent.id,
        enabled,
        primaryAgentEnabledQuery(level, projectPath),
      );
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

  /** Drop only this project's override of a global definition. */
  const resetInheritance = async (agent: PrimaryAgentDefinition) => {
    const projectPath = selectedProjectPath;
    if (!projectPath || !isPrimaryAgentOverridden(agent)) return;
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
      await api.resetPrimaryAgentEnabled(
        agent.id,
        primaryAgentEnabledQuery("global", projectPath),
      );
      await load();
      showToast(
        t("settings.capabilityInheritanceRestored", { name: agentLabel(agent) }),
        { variant: "success" },
      );
    } catch (error) {
      patchRow("global", agent.id, original);
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const moveToProject = async (
    agent: PrimaryAgentDefinition,
    projectPath: string,
  ) => {
    const key = rowKey("global", agent.id);
    if (!projectPath || busyId === key) return;
    setBusyId(key);
    try {
      await api.transferPrimaryAgent({
        id: agent.id,
        from: { level: "global" },
        to: { level: "project", projectPath },
      });
      setMoveDestinationFor(null);
      setMoveProjectChoice("");
      await load();
      const target =
        options.find((project) => project.path === projectPath)?.name ??
        projectDisplayName(projectPath);
      showToast(
        t("settings.capabilityMoved", { name: agentLabel(agent), target }),
        { variant: "success" },
      );
    } catch (error) {
      reportError(error);
    } finally {
      setBusyId(null);
    }
  };

  const moveToGlobal = async (agent: PrimaryAgentDefinition) => {
    const projectPath = agent.projectPath ?? selectedProjectPath;
    if (!projectPath) {
      showToast(t("settings.selectProjectFirst"), { variant: "error" });
      return;
    }
    const key = rowKey("project", agent.id);
    if (busyId === key) return;
    setBusyId(key);
    try {
      await api.transferPrimaryAgent({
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

  const renderRow = (agent: PrimaryAgentDefinition) => {
    const name = agentLabel(agent);
    const level = agent.scope === "project" ? "project" : "global";
    const key = rowKey(level, agent.id);
    const busy = busyId === key;
    const isArmed = armed === key;
    const overridden =
      level === "global" && selectedProjectPath !== null && isPrimaryAgentOverridden(agent);
    const items: CapabilityMenuItem[] = [
      {
        key: "reveal",
        label: t("settings.capabilityReveal"),
        icon: <IconFolderOpen size={14} />,
        onSelect: () => {
          setMenuFor(null);
          void reveal(agent);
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
    return (
      <CapabilityRow
        key={key}
        glyph={<IconBot size={16} />}
        name={name}
        off={!isPrimaryAgentEnabled(agent)}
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
          </>
        }
        description={agent.description || t("settings.noCapabilityDescription")}
        meta={
          agent.source?.path ? (
            <>
              <code>{agent.source.path}</code>
            </>
          ) : undefined
        }
        actions={
          <>
            <TooltipButton
              type="button"
              className="settings-icon-button"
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
              checked={isPrimaryAgentEnabled(agent)}
              busy={busy}
              label={t("settings.toggleCapability", { name })}
              onChange={() => void toggle(agent, level)}
            />
          </>
        }
      />
    );
  };

  const renderBuiltin = (agent: PrimaryAgentDefinition) => (
    <CapabilityRow
      key={`builtin:${agent.id}`}
      glyph={<IconBot size={16} />}
      name={agentLabel(agent)}
      badges={<span className="agent-capability-badge">{t(scopeBadgeKey(agent.scope))}</span>}
      description={agent.description || t("settings.noCapabilityDescription")}
      actions={<></>}
    />
  );

  const addButton = (
    <CapabilityButton variant="primary" onClick={openCreate}>
      <IconPlus size={14} />
      {t("primaryAgent.add")}
    </CapabilityButton>
  );

  return (
    <AgentCapabilityPage className="agent-primary-agents-page">
      <section className="settings-subsection" aria-labelledby="primary-agent-list-heading">
        <h2 id="primary-agent-list-heading" className="settings-subsection-title">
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
              // The open sheet captured its project: switching it here could
              // only confuse which project the sheet would write to.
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
            aria-labelledby="primary-agent-move-title"
          >
            <div className="settings-card-heading-line">
              <h3 id="primary-agent-move-title" className="settings-card-heading">
                {t("settings.capabilityMoveTitle", {
                  name: agentLabel(moveDestinationFor),
                })}
              </h3>
            </div>
            <div className="agent-capability-move-picker">
              <SettingsMenuSelect
                label={t("settings.capabilityMoveDestinationLabel")}
                value={moveProjectChoice}
                onChange={setMoveProjectChoice}
                options={options.map((project) => ({
                  id: project.path,
                  label: project.name,
                }))}
              />
              <CapabilityButton
                variant="primary"
                disabled={
                  !moveProjectChoice ||
                  busyId === rowKey("global", moveDestinationFor.id)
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
        <CapabilityPanel loading={loading} refreshing={refreshing} loadingLabel={t("settings.loadingCapabilities")}>
          {diagnostics.length > 0 ? (
            <p
              className="agent-capability-scope-note"
              title={diagnostics.map((entry) => `${entry.path}: ${entry.message}`).join("\n")}
            >
              {t("primaryAgent.diagnosticsNote", { count: diagnostics.length })}
            </p>
          ) : null}
          {noMatches ? (
            <CapabilityEmpty
              message={t("settings.capabilityNoMatches")}
              icon={<IconBot size={18} />}
            />
          ) : (
            <>
              {builtin.length > 0 ? (
                <>
                  <CapabilityGroupHeader label={t("primaryAgent.scopeBuiltin")} count={builtin.length} />
                  {builtin.map(renderBuiltin)}
                </>
              ) : null}
              <CapabilityGroupHeader
                label={t("primaryAgent.scopeGlobal")}
                count={global.length}
              />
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

      {editor ? (
        <PrimaryAgentEditorSheet
          draft={editor.draft}
          setDraft={(draft) => setEditor((current) => (current ? { ...current, draft } : current))}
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
          onReveal={editor.editing ? () => void reveal(editor.editing as PrimaryAgentDefinition) : undefined}
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
