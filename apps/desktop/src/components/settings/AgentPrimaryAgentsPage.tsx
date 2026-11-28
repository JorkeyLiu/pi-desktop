import { useCallback, useMemo, useState } from "react";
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
import { IconBot, IconFolderOpen, IconPencil, IconPlus, IconTrash } from "../icons";
import { TooltipButton } from "../ui";

const EMPTY_CATALOG: PrimaryAgentCatalog = { agents: [], diagnostics: [] };

type EditorState = {
  draft: PrimaryAgentDraft;
  editing: PrimaryAgentDefinition | null;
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

  const projectAvailable = selectedProjectPath !== null;

  const fetchCatalog = useCallback(async (): Promise<PrimaryAgentCatalog> => {
    const catalog = await api.primaryAgentCatalog(
      selectedProjectPath ? { projectPath: selectedProjectPath } : {},
    );
    return { agents: catalog.agents ?? [], diagnostics: catalog.diagnostics ?? [] };
  }, [selectedProjectPath]);

  const {
    data: { agents, diagnostics },
    loading,
    refreshing,
    reload: load,
  } = useHostCollection(fetchCatalog, EMPTY_CATALOG, (error) =>
    showToast(error instanceof Error ? error.message : String(error), { variant: "error" }),
  );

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

  const openCreate = () =>
    setEditor({
      draft: emptyPrimaryAgentDraft(projectAvailable ? "project" : "global"),
      editing: null,
    });

  const openEdit = async (agent: PrimaryAgentDefinition) => {
    setBusyId(agent.id);
    try {
      const result = await api.readPrimaryAgent(
        agent.id,
        agent.scope === "project" && selectedProjectPath
          ? { projectPath: selectedProjectPath }
          : {},
      );
      setEditor({
        draft: draftFromPrimaryAgent(result.agent ?? agent),
        editing: result.agent ?? agent,
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const save = async () => {
    if (!editor) return;
    const { draft, editing } = editor;
    const payload = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      prompt: draft.prompt,
    };
    setSaving(true);
    try {
      if (editing) {
        await api.updatePrimaryAgent(editing.id, {
          ...payload,
          ...(editing.scope === "project" && selectedProjectPath
            ? { projectPath: selectedProjectPath }
            : {}),
        });
        showToast(t("primaryAgent.saved", { name: payload.name }), { variant: "success" });
      } else {
        if (draft.scope === "project" && !selectedProjectPath) return;
        await api.createPrimaryAgent({
          ...payload,
          scope: draft.scope,
          ...(draft.scope === "project" && selectedProjectPath
            ? { projectPath: selectedProjectPath }
            : {}),
        });
        showToast(t("primaryAgent.created", { name: payload.name }), { variant: "success" });
      }
      await load();
      setEditor(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  const reveal = async (agent: PrimaryAgentDefinition) => {
    try {
      await api.revealPrimaryAgent(agent.id, {
        ...(agent.scope === "project" ? { scope: "project" as const } : { scope: "global" as const }),
        ...(agent.scope === "project" && selectedProjectPath
          ? { projectPath: selectedProjectPath }
          : {}),
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const remove = async (agent: PrimaryAgentDefinition) => {
    setBusyId(agent.id);
    try {
      await api.removePrimaryAgent(agent.id, {
        ...(agent.scope === "project" ? { scope: "project" as const } : { scope: "global" as const }),
        ...(agent.scope === "project" && selectedProjectPath
          ? { projectPath: selectedProjectPath }
          : {}),
      });
      await load();
      showToast(t("settings.capabilityDeleted", { name: agentLabel(agent) }), {
        variant: "success",
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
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
            if (!saving) setEditor(null);
          }}
          onSave={() => void save()}
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
