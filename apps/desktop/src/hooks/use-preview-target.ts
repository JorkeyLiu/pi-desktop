import { useChatSessionCapability } from "./use-chat-session-capability";
import { sessionAllows } from "../lib/remote-session-safety";
import { useSlotSessionId } from "../plugins/renderer-slots/use-slots";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { isActiveInProject } from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { resolveCurrentProjectPath } from "../lib/session-panes";
import { normalizeProjectPath } from "../lib/sidebar-session-groups";
import { api } from "../lib/api";
import { isAbsoluteFilePath, isHtmlFilePath, toWorkspaceRel, type ChatPreviewTarget } from "../lib/chat-links";
import { openHttpUrl } from "../lib/open-http-url";
import {
  BROWSER_PLUGIN_TAB,
  FILE_MANAGER_PLUGIN_TAB,
  fileManagerPluginTab,
  hasPluginView,
} from "../lib/work-panel-tabs";

/**
 * Open one target the transcript named.
 *
 * A file never opens its own path directly. It goes through the same
 * completion the message body uses (`useOpenChatFileRef`, ADR 0262), so the
 * surface that named the file stops deciding where it shows: a tool row's
 * summary and a tool result's file/match list land in the bundled file view on
 * a project file exactly like a chat chip, and fall back the same way when the
 * view, the file, or the reference is not there. One opener for the whole
 * transcript is also what keeps a shorthand honest — a click opens the file
 * that matched, or reports that nothing did. HTTP(S) URLs follow the Link
 * open destination setting.
 */
export function useOpenPreviewTarget() {
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const openFileRef = useOpenChatFileRef();
  return useCallback(
    (target: ChatPreviewTarget) => {
      if (!localToolsAllowed) return;
      if (target.kind === "file") {
        // Tool rows name agent-chosen paths, so they never open through the
        // chat user-link capability (ADR 0342): an outside-roots absolute path
        // keeps reporting the access limit here.
        return openFileRef(
          target.path,
          undefined,
          undefined,
          {
            line: target.line,
            column: target.column,
          },
          { allowUserLink: false },
        );
      }
      if (target.kind === "session") {
        void useAppStore.getState().selectSession(target.sessionId).catch(() => undefined);
        return;
      }
      openHttpUrl(target.url);
    },
    [localToolsAllowed, openFileRef],
  );
}

/** Dot-relative references resolve against the markdown file being viewed. */
function isDotRelative(path: string): boolean {
  return path.startsWith("./") || path.startsWith("../");
}

/**
 * Where a chat file reference goes next.
 *
 * `resolved` is the completed in-roots file (ADR 0262). `userLink` is an
 * absolute local path outside every allowed root (ADR 0342): completion
 * refused it, but the user's click may still open that exact file through
 * the user-link capability — no completion, no guessing, no restriction
 * report. Missing, relative, and shorthand tokens never become user links.
 */
export type ChatFileRefTarget =
  | { kind: "resolved"; ref: ResolvedChatFileRef }
  | { kind: "userLink"; path: string };

/**
 * An absolute local path as the main process would read it: without the
 * composer sigil or a trailing `:line[:col]` position, both of which travel
 * beside the path rather than inside it.
 */
function asUserLinkPath(raw: string): string | null {
  const token = String(raw ?? "").trim().replace(/^@/, "").replace(/:\d+(?::\d+)?$/, "");
  return token && isAbsoluteFilePath(token) ? token : null;
}

/**
 * Where a chat file reference actually landed.
 *
 * The reference is completed in the main process first, because the token is
 * routinely a shorthand: an agent that works on `/root/dir/openimage.js` names
 * only `openimage.js` in its reply, and the open project answers before the
 * session's own scratch store does.
 *
 * Completion also picks how the file is addressed. A file in the project's
 * **primary** folder travels as a project-relative path, exactly as before; a
 * file in any other folder of the same project group (ADR 0249) can only be
 * named by its absolute path, and the file view switches its own folder to the
 * one that contains it. Scratch and attachment files are absolute too.
 *
 * A reference that matches nothing is reported here, once, so every action
 * built on a reference stays honest about a shorthand that resolved to
 * nothing instead of acting on a differently named file.
 */
export type ResolvedChatFileRef = {
  /** The address the host accepts for this reference. */
  path: string;
  /** The absolute path; the one spelling that resolves from anywhere. */
  absolutePath: string;
  /** Project-relative spelling; null when the file sits outside the project. */
  relativePath: string | null;
  /** True for a match inside a folder the open project registers (ADR 0249). */
  inProject: boolean;
  /** True when that folder is the project's primary one. */
  primary: boolean;
  /** Session-owned generated artifacts, rather than imported attachments. */
  scratch: boolean;
};

/**
 * Load the bundled file view on demand when a user explicitly opens a project
 * file. Its enabled state can be off or its runtime can have failed even though
 * the app still ships the plugin; project scope and the recorded ui.view grant
 * remain authoritative.
 */
const fileManagerViewLoads = new Map<string, Promise<boolean>>();

/** The stored workspace counts as remote only when it is the resolved root
 * itself; a focused local session resolves locally even while the stored
 * fallback still names a remote workspace. */
function storedWorkspaceIsRemoteRoot(
  state: ReturnType<typeof useAppStore.getState>,
  root: string | null,
): boolean {
  return Boolean(
    state.workspace?.remote &&
      root !== null &&
      normalizeProjectPath(state.workspace.path) === root,
  );
}

async function ensureFileManagerView(workspacePath: string | null): Promise<boolean> {
  const key = workspacePath ?? "";
  const pending = fileManagerViewLoads.get(key);
  if (pending) return pending;

  const load = (async () => {
    try {
      const views = await api.listPluginViews();
      useAppStore.setState({ pluginViews: views });
      if (hasPluginView(views, FILE_MANAGER_PLUGIN_TAB)) return true;

      const { plugins } = await api.listPlugins();
      const fileManager = plugins.find(
        (plugin) => plugin.id === FILE_MANAGER_PLUGIN_TAB.pluginId,
      );
      if (
        !fileManager?.bundled ||
        !fileManager.permissions.includes("ui.view") ||
        resolveCurrentProjectPath(useAppStore.getState()) !== workspacePath ||
        !isActiveInProject(
          { ...fileManager, enabled: true },
          workspacePath,
        )
      ) {
        return false;
      }

      if (!fileManager.enabled) {
        await api.enablePlugin(fileManager.id);
      } else {
        // The host can finish booting before the bundled plugin runtime has
        // restored its view. Reloading here joins that gap and retries a failed
        // startup without changing the user's scope or permission grants.
        const result = await api.reloadPlugin(fileManager.id);
        if (result.review) return false;
      }

      const refreshedViews = await api.listPluginViews();
      useAppStore.setState({ pluginViews: refreshedViews });
      return hasPluginView(refreshedViews, FILE_MANAGER_PLUGIN_TAB);
    } catch {
      return false;
    }
  })();
  fileManagerViewLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (fileManagerViewLoads.get(key) === load) fileManagerViewLoads.delete(key);
  }
}

function useResolveChatFileRef() {
  const paneSessionId = useSlotSessionId();
  const { t } = useTranslation();
  const workspacePath = useAppStore((s) => resolveCurrentProjectPath(s));
  const sessionId = useAppStore((s) => s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    async (
      path: string,
      baseDir?: string,
    ): Promise<ChatFileRefTarget | null> => {
      const state = useAppStore.getState();
      const ownerId = paneSessionId || state.activeSessionId;
      const session = state.sessions.find((item) => item.id === ownerId);
      if (!sessionAllows(session ?? (ownerId?.startsWith("remote:") ? { id: ownerId } : undefined), "canUseLocalTools")) return null;
      const raw = String(path ?? "").trim();
      if (!raw) return null;
      // `./x` and `../x` are the one shape the caller resolves better than the
      // main process can: the base is the markdown file on screen, which only
      // the caller knows. Everything else is completed against the roots.
      const anchored = isDotRelative(raw)
        ? toWorkspaceRel(raw, workspacePath, baseDir)
        : null;
      let result;
      try {
        result = await api.fsResolveRef(anchored ?? raw, ownerId);
      } catch {
        showToast(t("chat.fileRefLookupFailed"), { variant: "error" });
        return null;
      }
      const match = result.match;
      if (!match) {
        // ADR 0342: an absolute path outside every allowed root is not a
        // restriction to report — the user's click opens that exact file
        // through the user-link capability instead.
        if (result.reason === "outside-allowed-roots") {
          const userLink = asUserLinkPath(anchored ?? raw);
          if (userLink) return { kind: "userLink", path: userLink };
        }
        const key = result.reason === "outside-allowed-roots"
          ? "chat.fileRefRestricted"
          : "chat.fileRefMissing";
        showToast(t(key, { name: raw }), { variant: "error" });
        return null;
      }
      if (match.root !== "workspace") {
        return {
          kind: "resolved",
          ref: {
            path: match.absolutePath,
            absolutePath: match.absolutePath,
            relativePath: null,
            inProject: false,
            primary: false,
            scratch: match.sessionScratch === true,
          },
        };
      }
      // A project group can hold several folders, and a relative path always
      // means the primary one, so a file from a sibling folder travels by its
      // absolute path and the file view switches to that folder (ADR 0263).
      const primary = match.projectRoot ? match.projectRoot.primary : true;
      return {
        kind: "resolved",
        ref: {
          path: primary ? match.relativePath : match.absolutePath,
          absolutePath: match.absolutePath,
          relativePath: match.relativePath,
          inProject: true,
          primary,
          scratch: false,
        },
      };
    },
    [paneSessionId, sessionId, showToast, t, workspacePath],
  );
}

/**
 * Open a file reference the conversation mentioned.
 *
 * A project or session-scratch `.html` page stays with the side browser
 * (ADR 0163): it is a page to run, not a file to read. A direct click on a
 * plain project file starts or retries the bundled file view; a positioned
 * `path:line` reference uses the host file tab, which can scroll to the line.
 * The plugin view accepts opaque path locations and has no line-navigation
 * contract, so positioned references keep their path unchanged and use the
 * host viewer's existing scroll support. Other scratch and attachment files
 * also use the host file tab.
 */
export function useOpenChatFileRef() {
  const { t } = useTranslation();
  const paneSessionId = useSlotSessionId();
  const resolveRef = useResolveChatFileRef();
  const workspacePath = useAppStore((s) => resolveCurrentProjectPath(s));
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const openFile = useAppStore((s) => s.openFileInWorkPanel);
  const openUrl = useAppStore((s) => s.openUrlInWorkPanel);
  const openTab = useAppStore((s) => s.openWorkPanelTab);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (
      path: string,
      baseDir?: string,
      mimeType?: string,
      position?: { line?: number; column?: number },
      options?: { allowUserLink?: boolean },
    ) => {
      const line = position?.line;
      const column = position?.column;
      void (async () => {
        const target = await resolveRef(path, baseDir);
        if (!target) return;
        const current = useAppStore.getState();
        if (
          resolveCurrentProjectPath(current) !== workspacePath ||
          current.activeSessionId !== sessionId
        ) {
          return;
        }
        // ADR 0342: the user clicked an absolute local path outside every
        // allowed root. Open that exact file in the host file tab's user-link
        // mode — no completion, no browser/file-manager routing (those are
        // project surfaces), and no restriction report.
        if (target.kind === "userLink") {
          if (options?.allowUserLink === false) {
            showToast(t("chat.fileRefRestricted", { name: String(path ?? "").trim() }), { variant: "error" });
            return;
          }
          if (storedWorkspaceIsRemoteRoot(current, workspacePath)) return;
          openFile(target.path, mimeType, { line, column }, { userLink: true });
          return;
        }
        const resolved = target.ref;
        const hasPosition = line !== undefined || column !== undefined;
        if (
          !storedWorkspaceIsRemoteRoot(current, workspacePath) &&
          !hasPosition &&
          (resolved.inProject || resolved.scratch) &&
          isHtmlFilePath(resolved.absolutePath)
        ) {
          if (!hasPluginView(current.pluginViews, BROWSER_PLUGIN_TAB)) {
            showToast(t("panel.pluginView.failed"), { variant: "error" });
            return;
          }
          openUrl(resolved.absolutePath);
          return;
        }
        if (!storedWorkspaceIsRemoteRoot(current, workspacePath) && resolved.inProject && !hasPosition) {
          if (await ensureFileManagerView(workspacePath)) {
            const latest = useAppStore.getState();
            if (
              resolveCurrentProjectPath(latest) !== workspacePath ||
              latest.activeSessionId !== sessionId
            ) {
              return;
            }
            openTab(fileManagerPluginTab(resolved.path));
            return;
          }
          const latest = useAppStore.getState();
          if (
            resolveCurrentProjectPath(latest) !== workspacePath ||
            latest.activeSessionId !== sessionId
          ) {
            return;
          }
          showToast(t("chat.fileManagerUnavailable"), { variant: "error" });
        }
        openFile(resolved.path, mimeType, { line, column });
      })();
    },
    [
      openFile,
      openTab,
      openUrl,
      resolveRef,
      sessionId,
      showToast,
      t,
      workspacePath,
    ],
  );
}

/**
 * Show a file reference in the system file manager.
 *
 * It travels through the same completion and the same address rule a click
 * uses (`useOpenChatFileRef`), so a right-click never reveals a differently
 * named file that happens to sit in the same folder: a reference that matched
 * nothing says so instead.
 */
export function useRevealChatFileRef() {
  const { t } = useTranslation();
  const resolveRef = useResolveChatFileRef();
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (path: string, baseDir?: string) => {
      void (async () => {
        const target = await resolveRef(path, baseDir);
        if (!target) return;
        // Reveal stays on the contained channel (ADR 0342 leaves `fsReveal`
        // unchanged), so a user-link path outside the roots is still refused
        // here instead of revealing a differently named file.
        if (target.kind === "userLink") {
          showToast(t("chat.fileRefRestricted", { name: path }), { variant: "error" });
          return;
        }
        try {
          await api.fsReveal(target.ref.path, sessionId);
        } catch {
          showToast(t("chat.fileRevealFailed"), { variant: "error" });
        }
      })();
    },
    [resolveRef, sessionId, showToast, t],
  );
}

/**
 * Copy a reference as an address a user can paste somewhere else.
 *
 * "Full" is the absolute path, the one spelling that resolves from any working
 * directory. "Relative" is the project-relative spelling, and only a file
 * inside the open project has one: a scratch or attachment file says so
 * instead of handing back an absolute path under a name that promises
 * something else.
 */
export function useCopyChatFileRef() {
  const { t } = useTranslation();
  const resolveRef = useResolveChatFileRef();
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (
      path: string,
      baseDir: string | undefined,
      kind: "absolute" | "relative",
    ) => {
      void (async () => {
        const target = await resolveRef(path, baseDir);
        if (!target) return;
        // Copying an address needs no containment: an absolute user-link path
        // copies as itself, while a relative spelling still needs its root.
        const resolved = target.kind === "userLink"
          ? { absolutePath: target.path, relativePath: null as string | null }
          : target.ref;
        const value =
          kind === "absolute" ? resolved.absolutePath : resolved.relativePath;
        if (!value) {
          showToast(t("chat.relativePathUnavailable"), { variant: "error" });
          return;
        }
        try {
          await navigator.clipboard.writeText(value);
          showToast(t("chat.copied"), { variant: "success" });
        } catch {
          showToast(t("chat.copyFailed"), { variant: "error" });
        }
      })();
    },
    [resolveRef, showToast, t],
  );
}
