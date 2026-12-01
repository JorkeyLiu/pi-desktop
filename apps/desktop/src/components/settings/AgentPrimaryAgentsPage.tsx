import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PrimaryAgentCatalog, PrimaryAgentDefinition } from "@pi-desktop/shared";
import { api } from "../../lib/api";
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
  CapabilityToolbar,
  matchesCapabilitySearch,
  projectDisplayName,
  useAgentProjects,
  useArmedDelete,
  type CapabilityMenuItem,
} from "./AgentCapabilityLayout";
import {
  PrimaryAgentEditorSheet,
  draftFromPrimaryAgent,
  emptyPrimaryAgentDraft,
  type PrimaryAgentDraft,
} from "./PrimaryAgentEditorSheet";
import { primaryAgentErrorMessage } from "./primary-agent-errors";
import { IconBot, IconFolderOpen, IconPencil, IconPlus, IconTrash } from "../icons";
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

function agentLabel(agent: PrimaryAgentDefinition): string {
  return agent.name?.trim() || agent.id;
}

function scopeBadgeKey(scope: PrimaryAgentDefinition["scope"]): string {
  if (scope === "global") return "primaryAgent.scopeGlobal";
  if (scope === "project") return "primaryAgent.scopeProject";
  return "primaryAgent.scopeBuiltin";
}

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
  const showToast = useAppStore((state) => state.showToast);
  const { selectedProjectPath, setSelectedProjectPath, options } = useAgentProjects();
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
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
    const payload = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      prompt: draft.prompt,
    };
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
    setSaving(true);
    try {
      const result = editing
        ? await api.updatePrimaryAgent(editing.id, { ...payload, scope, projectPath })
        : await api.createPrimaryAgent({ ...payload, scope, projectPath });
      // A null record means the host wrote nothing (the definition moved or
      // disappeared): that is a failure, never a success toast.
      if (!result.agent) {
        showToast(t("primaryAgent.errorNotFound"), { variant: "error" });
        await load();
        return;
      }
      showToast(
        editing
          ? t("primaryAgent.saved", { name: payload.name })
          : t("primaryAgent.created", { name: payload.name }),
        { variant: "success" },
      );
      await load();
      setEditor(null);
    } catch (error) {
      reportError(error);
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
    setBusyId(agent.id);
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

  const renderRow = (agent: PrimaryAgentDefinition) => {
    const name = agentLabel(agent);
    const busy = busyId === agent.id;
    const isArmed = armed === agent.id;
    const items: CapabilityMenuItem[] = [
      {
        key: "reveal",
        label: t("primaryAgent.reveal"),
        icon: <IconFolderOpen size={14} />,
        onSelect: () => {
          setMenuFor(null);
          void reveal(agent);
        },
      },
      {
        key: "remove",
        label: isArmed ? t("settings.capabilityRemoveConfirm") : t("primaryAgent.remove"),
        icon: <IconTrash size={14} />,
        danger: true,
        onSelect: () => {
          if (isArmed) {
            setMenuFor(null);
            void remove(agent);
          } else {
            setArmed(agent.id);
          }
        },
      },
    ];
    return (
      <CapabilityRow
        key={`${agent.scope}:${agent.id}`}
        glyph={<IconBot size={16} />}
        name={name}
        menuOpen={menuFor === agent.id}
        badges={
          <span className="agent-capability-badge">{t(scopeBadgeKey(agent.scope))}</span>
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
            <CapabilityRowMenu
              label={t("primaryAgent.rowActions", { name })}
              items={items}
              disabled={busy}
              open={menuFor === agent.id}
              onOpenChange={(open) => {
                setMenuFor(open ? agent.id : null);
                if (!open) setArmed(null);
              }}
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
              disabled={editor !== null}
              onChange={setSelectedProjectPath}
            />
          }
          actions={addButton}
        />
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
          onClose={() => {
            if (!saving) {
              readToken.current += 1;
              setEditor(null);
            }
          }}
          onSave={() => void save()}
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
