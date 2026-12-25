/**
 * The mounted-window render path: `TranscriptHistory` receives the
 * bounded tail view of a 10,000-row projection and materializes exactly
 * that window. The visit-count regression for the underlying range
 * traversal lives in `snapshot-collections.test.mjs` (counted inside the
 * bundled production walk); this test proves the real React path renders
 * the retained window's rows — and only those rows.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

test("TranscriptHistory renders a retained tail window from a 10,000-row projection", async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { TranscriptHistory } = await vite.ssrLoadModule(
      "/src/features/chat/transcript/AssistantTurn.tsx",
    );
    const { getTranscriptProjection } = await vite.ssrLoadModule(
      "/src/lib/transcript-projection.ts",
    );
    const { SlotSessionProvider } = await vite.ssrLoadModule(
      "/src/plugins/renderer-slots/use-slots.tsx",
    );
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });

    const SIZE = 10_000;
    const WINDOW = 60;
    const messages = Array.from({ length: SIZE }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 ? "assistant" : "user",
      content: `Content ${index}`,
      createdAt: "2026-09-30T00:00:00.000Z",
    }));
    const projection = getTranscriptProjection(messages);
    const tailWindow = projection.entries.range(projection.entries.length - WINDOW);

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          SlotSessionProvider,
          { sessionId: "fixture" },
          createElement(TranscriptHistory, { entries: tailWindow, isRunning: false }),
        ),
      ),
    );

    const renderedIds = [...html.matchAll(/data-message-id="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(
      renderedIds,
      Array.from({ length: WINDOW }, (_, offset) => `m-${SIZE - WINDOW + offset}`),
      "only the retained tail window renders, in order",
    );
    assert.ok(!html.includes("m-0"), "cold history outside the window never renders");
  } finally {
    await vite.close();
  }
});
