import assert from "node:assert/strict";
import { register } from "node:module";
import i18n from "i18next";
import test from "node:test";
import { languageRowSsr } from "./helpers/language-row-ssr.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { catalogs, flattenCatalog } = await import("@pi-desktop/i18n");
const { applyAppLanguage, resolveAppLanguage } = await import(
  "../src/lib/renderer-language.ts"
);

await i18n.init({
  lng: "en",
  fallbackLng: "en",
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

/** The OS locale the shell sees before a stored setting overrides it. */
function stubEnvironment(t, osLocale) {
  const hadWindow = "window" in globalThis;
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { locale: osLocale } };
  const previousDocument = globalThis.document;
  globalThis.document = { documentElement: { lang: "" } };
  t.after(() => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
    globalThis.document = previousDocument;
  });
}

test("a persisted traditional-Chinese choice reads as Simplified Chinese", async (t) => {
  stubEnvironment(t, "en-US");
  assert.equal(resolveAppLanguage("zh-TW"), "zh-CN");

  await applyAppLanguage("zh-TW");
  assert.equal(i18n.language, "zh-CN");
  assert.equal(i18n.t("app.tagline"), catalogs["zh-CN"].app.tagline);
  assert.equal(globalThis.document.documentElement.lang, "zh-CN");
});

test("a persisted removed non-Chinese choice reads as English", async (t) => {
  stubEnvironment(t, "zh-CN");
  assert.equal(resolveAppLanguage("tr"), "en");

  await applyAppLanguage("tr");
  assert.equal(i18n.language, "en");
  assert.equal(i18n.t("app.tagline"), catalogs.en.app.tagline);
  assert.equal(globalThis.document.documentElement.lang, "en");
});

test("auto follows the OS locale through the shipped locale policy", async (t) => {
  stubEnvironment(t, "zh-Hant-TW");
  assert.equal(resolveAppLanguage("auto"), "zh-CN");
  assert.equal(resolveAppLanguage(undefined), "zh-CN");

  globalThis.window = { piDesktop: { locale: "de-DE" } };
  assert.equal(resolveAppLanguage("auto"), "en");
});

test("choosing a shipped language applies its catalog, and auto returns to the OS", async (t) => {
  stubEnvironment(t, "zh-CN");

  await applyAppLanguage("zh-CN");
  assert.equal(i18n.language, "zh-CN");
  assert.equal(i18n.t("app.tagline"), catalogs["zh-CN"].app.tagline);

  await applyAppLanguage("en");
  assert.equal(i18n.language, "en");
  assert.equal(i18n.t("app.tagline"), catalogs.en.app.tagline);

  await applyAppLanguage("auto");
  assert.equal(i18n.language, "zh-CN");
  assert.equal(globalThis.document.documentElement.lang, "zh-CN");
});

test("an unrecognized persisted value keeps the auto behavior", async (t) => {
  stubEnvironment(t, "zh-CN");
  assert.equal(resolveAppLanguage("xx-YY"), "zh-CN");
});

test("the picker shows the effective shipped choice for a persisted old locale", async (t) => {
  const row = await languageRowSsr(t, { locale: "en-US" });
  const autoLabel = catalogs.en.settings.languageAuto;
  const label = (markup) =>
    markup.match(/settings-language-trigger-label">(.*?)</)?.[1];

  for (const [persisted, expected] of [
    ["zh-TW", "简体中文"],
    ["tr", "English"],
    ["zh-CN", "简体中文"],
    ["en", "English"],
    ["auto", autoLabel],
  ]) {
    assert.equal(
      label(row.render({ language: persisted })),
      expected,
      `persisted ${persisted} must render ${expected}`,
    );
  }
  assert.equal(label(row.render({})), autoLabel);
});
