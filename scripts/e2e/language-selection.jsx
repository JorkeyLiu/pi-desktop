// Production Settings language row, store, api and i18n with the host boundary
// stubbed. The probe walks a user path: a persisted language setting from an
// older install, the picker it selects, and the catalog the shell then applies.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { flattenCatalog } from "@pi-desktop/i18n/locale-info";
import { catalogs } from "@pi-desktop/i18n";
import { en } from "@pi-desktop/i18n/locales/en";
import { remoteEn, remoteZh } from "../../apps/desktop/src/locales/remote";
import { LanguageRow } from "../../apps/desktop/src/components/settings/LanguageRow";
import { initLanguageSync } from "../../apps/desktop/src/lib/app-language";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/settings.css";
import "../../apps/desktop/src/styles/ui-kit.css";

const flatEn = flattenCatalog(en);
const flatZh = flattenCatalog(catalogs["zh-CN"]);

// The only stubbed collaborator is the preload/host boundary. Settings writes
// round-trip like the host does, so a saved language reaches the store and the
// shell's own i18n subscription.
let persisted = { language: "zh-TW", theme: "dark" };
window.piDesktop = {
  platform: "darwin",
  locale: "zh-Hant-TW",
  on() {
    return () => {};
  },
  invoke(channel, input) {
    if (channel === "pi-desktop/settings/set") {
      persisted = input;
      return Promise.resolve({ ok: true, data: null });
    }
    if (channel === "pi-desktop/settings/get") {
      return Promise.resolve({ ok: true, data: persisted });
    }
    return Promise.resolve({ ok: true, data: null });
  },
};

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLang: "en",
  fallbackLng: "en",
  resources: {
    en: { remote: remoteEn, translation: flatEn },
    "zh-CN": { remote: remoteZh },
  },
  interpolation: { escapeValue: false },
});
document.documentElement.lang = "en";

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

function Probe() {
  const { t } = useTranslation();
  const settings = useAppStore((state) => state.settings);
  // Same body as the production settings save: write through api, then put the
  // accepted settings in the store, whose subscription applies the catalog.
  const saveSettings = async (patch) => {
    const nextSettings = { ...settings, ...patch };
    await api.setSettings(nextSettings);
    useAppStore.setState({ settings: nextSettings });
  };
  return (
    <>
      <div data-probe="tagline">{t("app.tagline")}</div>
      {settings ? <LanguageRow settings={settings} saveSettings={saveSettings} /> : null}
    </>
  );
}

const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(<Probe />));

const frames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const label = () => {
  const node = document.querySelector(".settings-language-trigger-label");
  return node ? node.textContent.trim() : "";
};
const trigger = () => document.querySelector(".settings-language-trigger");
const options = () => [...document.querySelectorAll(".settings-language-option")];
const click = (node) => node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
const currentOption = () =>
  options().find((option) => option.getAttribute("aria-selected") === "true");

async function settle(count = 3) {
  for (let step = 0; step < count; step += 1) await frames();
}

async function openPicker() {
  click(trigger());
  for (let step = 0; step < 20 && options().length === 0; step += 1) await frames();
  await settle();
}

async function choose(matchText) {
  if (options().length === 0) await openPicker();
  await settle();
  const option = options().find((node) => node.textContent.includes(matchText));
  if (!option) throw new Error(`no language option matching ${matchText}: ${options().map((node) => node.textContent).join(" | ")}`);
  click(option);
  await settle(6);
}

async function persistedLanguage(language) {
  useAppStore.setState({ settings: { ...persisted, language }, version: null });
  await settle(6);
}

window.languageProbe = async () => {
  // 1. An install that saved Traditional Chinese before this release.
  await persistedLanguage("zh-TW");
  check(document.documentElement.lang === "zh-CN", `zh-TW persists as zh-CN, got ${document.documentElement.lang}`);
  check(label() === "简体中文", `zh-TW picker label, got ${label()}`);
  check(document.querySelector("[data-probe=tagline]").textContent === flatZh["app.tagline"], "zh-TW tagline catalog");
  await openPicker();
  check(currentOption()?.textContent.includes("简体中文"), "zh-TW marks Simplified Chinese current");
  check(options().length === 3, `auto + two shipped locales, got ${options().length}`);

  // 2. English chosen in the picker.
  await choose("English");
  check(document.documentElement.lang === "en", `English applies, got ${document.documentElement.lang}`);
  check(label() === "English", `English picker label, got ${label()}`);
  check(document.querySelector("[data-probe=tagline]").textContent === flatEn["app.tagline"], "English tagline catalog");
  check(persisted.language === "en", `English persisted, got ${persisted.language}`);

  // 3. Auto returns to the OS locale (zh-Hant-TW reads Simplified Chinese).
  await openPicker();
  click(options()[0]);
  await settle(6);
  check(document.documentElement.lang === "zh-CN", `auto resolves the OS locale, got ${document.documentElement.lang}`);
  check(label() === flatZh["settings.languageAuto"], `auto picker label, got ${label()}`);
  check(persisted.language === "auto", `auto persisted, got ${persisted.language}`);

  // 4. A settings sync or backup that reintroduces a removed language id.
  await persistedLanguage("tr");
  check(document.documentElement.lang === "en", `removed id reads English, got ${document.documentElement.lang}`);
  check(label() === "English", `removed id picker label, got ${label()}`);
  check(document.querySelector("[data-probe=tagline]").textContent === flatEn["app.tagline"], "removed id tagline catalog");

  return { passed: failures.length === 0, failures };
};

window.languageProbeSurface = () => document.documentElement.lang;
await initLanguageSync();
