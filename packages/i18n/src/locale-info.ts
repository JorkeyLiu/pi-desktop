import type { EnglishCatalog } from "./locales/en/index.js";

export const defaultLocale = "en";

/**
 * Shipped UI locales. Native names are endonyms and must stay untranslated
 * in the picker (D073). English names are the stable sort/search labels.
 */
export const supportedLocales = [
  { id: "en", nativeName: "English", englishName: "English" },
  { id: "zh-CN", nativeName: "简体中文", englishName: "Chinese (Simplified)" },
] as const;

export type AppLocale = (typeof supportedLocales)[number]["id"];
export type AppLanguageSetting = "auto" | AppLocale;
export type { EnglishCatalog };

/**
 * Languages the shell used to translate and no longer ships. A value that
 * names one of them still has a deterministic reading; any other value the
 * shell never wrote is as good as `auto`.
 */
const retiredLanguages = ["tr", "de", "es", "fr", "ko", "pt"] as const;

function normalizedLocale(input?: string | null): string {
  return (input || "").trim().replaceAll("_", "-").toLowerCase();
}

export function isAppLocale(value: string | null | undefined): value is AppLocale {
  return supportedLocales.some((locale) => locale.id === value);
}

export function isAppLanguageSetting(
  value: string | null | undefined,
): value is AppLanguageSetting {
  return value === "auto" || isAppLocale(value);
}

/** Chinese in any script or region, or a language the shell stopped shipping. */
function isRetiredLocale(value: string | null | undefined): boolean {
  const tag = normalizedLocale(value);
  if (!tag) return false;
  if (tag === "zh" || tag.startsWith("zh-")) return true;
  return retiredLanguages.some(
    (language) => tag === language || tag.startsWith(`${language}-`),
  );
}

export function localeInfo(id: AppLocale) {
  return supportedLocales.find((locale) => locale.id === id)!;
}

/** English first, then the other shipped locales by English name. */
export function listedLocales(): (typeof supportedLocales)[number][] {
  const english = supportedLocales.find((locale) => locale.id === "en")!;
  const rest = supportedLocales
    .filter((locale) => locale.id !== "en")
    .slice()
    .sort((a, b) => a.englishName.localeCompare(b.englishName, "en"));
  return [english, ...rest];
}

/**
 * Fold any locale tag — the OS locale, a plugin push, a stored setting — into
 * a shipped UI locale. Chinese in any script or region reads Simplified
 * Chinese; every other language reads English (D073).
 */
export function resolveLocale(input?: string | null): AppLocale {
  const tag = normalizedLocale(input);
  if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
  return defaultLocale;
}

/**
 * Effective UI locale for a stored `settings.language`. `auto`, absent, and
 * values the shell never wrote follow the OS locale; a value the shell used
 * to ship keeps its deterministic reading regardless of the OS locale —
 * traditional Chinese reads Simplified Chinese, a removed language reads
 * English.
 */
export function resolveAppLanguage(
  language?: string | null,
  osLocale?: string | null,
): AppLocale {
  if (language && language !== "auto") {
    if (isAppLocale(language)) return language;
    if (isRetiredLocale(language)) return resolveLocale(language);
  }
  return resolveLocale(osLocale);
}

/**
 * The value the settings picker shows as selected. A stored locale the shell
 * no longer ships displays the locale it effectively reads, so the picker
 * never looks up an unknown id; anything unreadable shows `auto`.
 */
export function resolveAppLanguageSetting(
  language?: string | null,
): AppLanguageSetting {
  if (!language || language === "auto") return "auto";
  if (isAppLocale(language)) return language;
  if (isRetiredLocale(language)) return resolveLocale(language);
  return "auto";
}

export function flattenCatalog(
  obj: Record<string, unknown>,
  prefix = "",
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out[path] = value;
    } else if (value && typeof value === "object") {
      Object.assign(out, flattenCatalog(value as Record<string, unknown>, path));
    }
  }
  return out;
}
