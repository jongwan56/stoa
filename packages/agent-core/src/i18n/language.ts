/** The languages Stoa's words come in. English is the default and covers every sentence. */
export const LANGUAGES = ["en", "ko"] as const;
export type Language = (typeof LANGUAGES)[number];

/** This device's chosen language; without one, the browser's preferred languages decide. */
export const LANGUAGE_KEY = "stoa.language";

function supported(value: string | null | undefined): Language | null {
  const primary = value?.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.find((language) => language === primary) ?? null;
}

/** The language this device chose, or `null` to follow the browser. */
export function chosenLanguage(): Language | null {
  try {
    return supported(globalThis.localStorage?.getItem(LANGUAGE_KEY));
  } catch {
    return null;
  }
}

/** The chosen language, else the first preferred one Stoa speaks, else English. */
export function resolveLanguage(
  preferred: readonly string[] = globalThis.navigator?.languages ?? [],
): Language {
  return chosenLanguage() ?? preferred.map(supported).find((value) => value !== null) ?? "en";
}

/** Remembers `language` for this device, or follows the browser again with `null`. Words are read
 * once when the app starts, so the caller reloads the page. */
export function chooseLanguage(language: Language | null) {
  try {
    if (language) globalThis.localStorage?.setItem(LANGUAGE_KEY, language);
    else globalThis.localStorage?.removeItem(LANGUAGE_KEY);
  } catch {
    // Storage can be unavailable in hardened or embedded browsing contexts.
  }
}

/** The language this page speaks, fixed when it loads. */
export const language: Language = resolveLanguage();

/** The BCP 47 tag `Intl` formats this page's dates, numbers and sorting with. */
export const locale = language;
