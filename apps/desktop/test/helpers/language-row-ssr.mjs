/**
 * The production settings language row rendered through Vite SSR with the
 * production modules: the real picker, the real locale registry and the real
 * language resolution seam. The settings persistence boundary is the only
 * stubbed collaborator.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

export async function languageRowSsr(t, { locale = "en-US" } = {}) {
  const server = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const hadWindow = "window" in globalThis;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { piDesktop: { locale } };
  globalThis.document = { documentElement: { dataset: {}, lang: "" } };
  t.after(async () => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
    globalThis.document = previousDocument;
    await server.close();
  });

  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: catalogs.en } },
  });
  const { LanguageRow } = await server.ssrLoadModule(
    "/src/components/settings/LanguageRow.tsx",
  );

  return {
    /** Static markup of the row for one persisted settings value. */
    render(settings) {
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(LanguageRow, {
            settings,
            saveSettings: async () => {},
          }),
        ),
      );
    },
  };
}
