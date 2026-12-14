/**
 * Stoa's words outside the Agent Pane, with the Pane's own (`@stoa/agent-core/i18n`) and the
 * Server's and Host's (`crates/text/resources`, for sentences they send several people as keys),
 * in this page's language. Each area keeps its sentences in `resources/<language>/<area>.json`, and the
 * file's name is the first part of their keys: `shell.json`'s `sidebar.title` is
 * `text("shell.sidebar.title")`. English has every sentence; another language may leave one out,
 * which then reads in English.
 */
import { language } from "@stoa/agent-core/i18n/language";
import { createText } from "@stoa/agent-core/i18n/text";
import { catalogs } from "./catalogs";

export { catalogs };

export const { text, hasText, said } = createText([
  { locale: language, catalog: catalogs[language] },
  { locale: "en", catalog: catalogs.en },
]);

export { language, locale } from "@stoa/agent-core/i18n/language";

/** Marks the page with its language, which screen readers, browser translation and line breaking
 * read; `index.html` names English until the app starts. */
export function markDocumentLanguage() {
  document.documentElement.lang = language;
}

/** Names this device's language on a WebSocket URL, which carries no headers of the page's
 * choosing; the Server answers the socket in it. */
export function withLanguage(url: URL): URL {
  url.searchParams.set("language", language);
  return url;
}

/** A sentence the Server or a Host sent several people at once (`LocalizedText`): in this page's
 * language when it can say it from the key and values, else as the sender wrote it. */
export function localizedText(value: {
  key: string;
  params?: Readonly<Record<string, string>>;
  text: string;
}): string {
  return said(value.key, value.params ?? {}) ?? value.text;
}
