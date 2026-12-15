import i18n from "i18next";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";
import { resolveCurrentProjectPath } from "./session-panes";
import { trustedExtensionCommandName } from "@pi-desktop/shared";
import { BUILTIN_PRIMARY_AGENT_ID } from "@pi-desktop/shared";

/**
 * First-party command execution shared by the command palette and the
 * composer "/" dispatch (D123). Builtin ids run app actions locally; other
 * ids round-trip to the plugin runtime via commandPalette/execute.
 */
export async function runPaletteCommand(commandId: string): Promise<void> {
  const store = useAppStore.getState();
  switch (commandId) {
    case "builtin.session.new":
      await store.newSession();
      break;
    case "builtin.agent.compact":
      await store.compactContext();
      break;
    case "builtin.agent.rebuildContext":
      await store.rebuildContext();
      break;
    case "builtin.agent.undoContextRebuild":
      await store.undoContextRebuild();
      break;
    case "builtin.mode.agent": {
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (activeSession) {
        await store.configureActiveSession({
          agentId: BUILTIN_PRIMARY_AGENT_ID,
          providerId: activeSession.providerId,
          modelId: activeSession.modelId,
          thinkingLevel: activeSession.thinkingLevel,
        });
        // The explicit command is also the latest choice for this project's
        // future tasks, and replaces any older project-scoped pick there.
        const current = useAppStore.getState();
        current.rememberPrimaryAgent(
          { id: BUILTIN_PRIMARY_AGENT_ID, scope: "builtin" },
          resolveCurrentProjectPath(current) ?? undefined,
        );
      } else if (store.settings) {
        // Keep the command useful from the empty home, where no session has
        // been created yet. This is an explicit default change, so older
        // remembered picks must not shadow it.
        const next = { ...store.settings, defaultAgentId: BUILTIN_PRIMARY_AGENT_ID };
        await api.setSettings(next);
        useAppStore.setState({ settings: next });
        useAppStore.getState().resetPrimaryAgentDefaults();
      }
      break;
    }
    default: {
      // Trusted extension commands run inside the active session's sidecar
      // (spec 16 §8); without a session there is nothing to run them in.
      const extensionCommand = trustedExtensionCommandName(commandId);
      if (extensionCommand !== undefined) {
        await runExtensionCommand(extensionCommand, "");
        return;
      }
      await api.executeCommand(commandId);
    }
  }
}

export async function runExtensionCommand(name: string, args: string): Promise<void> {
  const store = useAppStore.getState();
  if (!store.activeSessionId) {
    throw new Error(i18n.t("plugins.agentExtension.commandNeedsSession"));
  }
  await api.runExtensionCommand({ sessionId: store.activeSessionId, name, args });
}
