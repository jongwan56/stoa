import daemonEn from "../../../../crates/text/resources/en/daemon.json";
import daemonAgentsEn from "../../../../crates/text/resources/en/daemonAgents.json";
import daemonKo from "../../../../crates/text/resources/ko/daemon.json";
import daemonAgentsKo from "../../../../crates/text/resources/ko/daemonAgents.json";
import { type Language, language } from "./language";
import en from "./resources/en.json";
import ko from "./resources/ko.json";

/** What fills a sentence's `{{name}}` slots; a `count` also picks the sentence's plural form. */
export type TextValues = Readonly<Record<string, string | number | boolean | null | undefined>>;

/** A language's sentences, grouped under dotted keys. */
export type Catalog = { readonly [name: string]: string | Catalog };

type Known = { sentences: Map<string, string>; plural: Intl.PluralRules };

const SLOT = /{{(.+?)}}/g;

/** Every sentence of a catalog under its dotted key. */
function sentences(catalog: Catalog, prefix = "", into = new Map<string, string>()) {
  for (const [name, value] of Object.entries(catalog)) {
    const key = prefix + name;
    if (typeof value === "string") into.set(key, value);
    else sentences(value, `${key}.`, into);
  }
  return into;
}

function slotValue(values: TextValues, name: string) {
  const key = name.trim();
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

function fill(sentence: string, values: TextValues) {
  return sentence.replace(SLOT, (slot, name: string) => {
    const value = slotValue(values, name);
    if (value === undefined) return slot;
    return value === null ? "" : String(value);
  });
}

/** `count` as the plural form's number, read as Rust's `stoa_text` reads it: a whole number, or
 * the text of a 64-bit integer, as another process sends it. Anything else picks no plural form. */
function pluralCount(count: TextValues[string]): number | undefined {
  if (typeof count === "number") return Number.isSafeInteger(count) ? count : undefined;
  if (typeof count !== "string" || !/^[+-]?\d+$/.test(count)) return undefined;
  const value = BigInt(count);
  return value >= -(2n ** 63n) && value < 2n ** 63n ? Number(value) : undefined;
}

/**
 * Words in the first of `languages` that has them. `text(key, values)` is the sentence under `key`
 * with its slots filled from `values`; a `count` that is an integer, or its text, first looks for
 * the language's plural form (`key_one`, `key_other`). A slot without a value stays as written, and a key no language knows
 * reads as itself. `hasText(key)` says whether some language has a sentence (not a group) there.
 * `said(key, values)` is for a key and values another process sent: the sentence, or `undefined`
 * when no language can say it with them, because no language has `key`, it has only plural forms
 * and `values` hold no integer `count`, or a slot has no value.
 */
export function createText(languages: readonly { locale: string; catalog: Catalog }[]) {
  const known: Known[] = languages.map(({ locale, catalog }) => ({
    sentences: sentences(catalog),
    plural: new Intl.PluralRules(locale),
  }));
  const sentence = (key: string, values?: TextValues) => {
    const count = pluralCount(values?.count);
    for (const language of known) {
      const found =
        (count !== undefined
          ? language.sentences.get(`${key}_${language.plural.select(count)}`)
          : undefined) ?? language.sentences.get(key);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return {
    text(key: string, values?: TextValues): string {
      const found = sentence(key, values);
      if (found === undefined) return key;
      return values ? fill(found, values) : found;
    },
    hasText(key: string): boolean {
      return known.some((language) => language.sentences.has(key));
    },
    said(key: string, values: TextValues): string | undefined {
      const found = sentence(key, values);
      // Slots are read before filling, since a value may itself hold `{{`.
      if (
        found === undefined ||
        [...found.matchAll(SLOT)].some(
          ([, name]) => slotValue(values, name as string) === undefined,
        )
      )
        return undefined;
      return fill(found, values);
    },
  };
}

/** The Pane's sentences, with the Host's that it renders by their full keys (`agentText()`):
 * `daemon.*` and `daemonAgents.*` from `crates/text/resources`. */
const catalogs: Record<Language, Catalog> = {
  en: { ...en, daemon: daemonEn, daemonAgents: daemonAgentsEn },
  ko: { ...ko, daemon: daemonKo, daemonAgents: daemonAgentsKo },
};

/** The language the Pane speaks: this page's (`language.ts`). What it has no words for is said in
 * English. */
export const textLanguage: Language = language;

export const { text, hasText, said } = createText([
  { locale: textLanguage, catalog: catalogs[textLanguage] },
  { locale: "en", catalog: catalogs.en },
]);
