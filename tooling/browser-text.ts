/**
 * The words the browser checks find on the page, in the language their pages speak
 * (`BROWSER_LOCALE`). The page's own `text` reads the catalogs through Vite; these checks run in
 * Bun, so they read the same catalogs from disk.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Catalog, createText } from "../packages/agent-core/src/i18n/text";

/** The browser locale every check's pages use. */
export const BROWSER_LOCALE = "ko-KR";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function catalog(language: string): Catalog {
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Catalog;
  const areas = (directory: string): Catalog =>
    Object.fromEntries(
      readdirSync(join(repo, directory, language))
        .filter((name) => name.endsWith(".json"))
        .map((name) => [
          name.slice(0, -".json".length),
          json(join(repo, directory, language, name)),
        ]),
    );
  return {
    ...json(join(repo, "packages/agent-core/src/i18n/resources", `${language}.json`)),
    ...areas("crates/text/resources"),
    ...areas("apps/web/src/i18n/resources"),
  };
}

const language = BROWSER_LOCALE.split("-")[0] as string;

export const { text } = createText([
  { locale: language, catalog: catalog(language) },
  { locale: "en", catalog: catalog("en") },
]);
