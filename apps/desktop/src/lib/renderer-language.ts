import i18n from "i18next";
import {
  flattenCatalog,
  resolveAppLanguage as resolveStoredLanguage,
  type AppLocale,
} from "@pi-desktop/i18n/locale-info";
import type { AppSettings } from "@pi-desktop/shared";
import { loadRendererCatalog } from "./renderer-catalogs.ts";

export type AppLanguageSetting = NonNullable<AppSettings["language"]>;

/**
 * Authoritative OS locale for "auto" detection.
 *
 * The renderer's `navigator.language` often reports `en-US` regardless of
 * the actual system language, so we prefer the main-process
 * `app.getLocale()` exposed synchronously by the preload bridge.
 */
export function resolveOsLocale(): string {
  const bridged =
    typeof window === "undefined" ? undefined : window.piDesktop?.locale;
  const navigatorLocale =
    typeof navigator === "undefined"
      ? undefined
      : navigator.language ||
        (navigator as { userLanguage?: string }).userLanguage;
  return bridged || navigatorLocale || "en-US";
}

/**
 * Concrete locale for a stored language setting. `auto`/absent follows the OS
 * locale; a stored locale the shell no longer ships keeps the registry's
 * deterministic reading instead of falling back to the OS.
 */
export function resolveAppLanguage(language: AppSettings["language"]): AppLocale {
  return resolveStoredLanguage(language, resolveOsLocale());
}

let languageRequest = 0;
let languageApplyQueue = Promise.resolve();

export async function applyAppLanguage(
  language: AppSettings["language"],
): Promise<void> {
  const target = resolveAppLanguage(language);
  const request = ++languageRequest;
  const apply = languageApplyQueue.then(async () => {
    if (request !== languageRequest) return;
    const catalog = await loadRendererCatalog(target);
    if (request !== languageRequest) return;
    i18n.addResourceBundle(
      target,
      "translation",
      flattenCatalog(catalog as unknown as Record<string, unknown>),
      true,
      true,
    );
    await i18n.changeLanguage(target);
    if (request === languageRequest) document.documentElement.lang = target;
  });
  languageApplyQueue = apply.catch(() => undefined);
  await apply;
}
