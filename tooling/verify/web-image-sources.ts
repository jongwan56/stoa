import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = "apps/web";
const sourceExtensions = /\.(ts|tsx|mts|cts|js|jsx)$/;
const importPattern = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
/** Notices the Vite config reads from `third_party/` for the build to ship. (It also reads the
 * root Cargo.toml, but only for a version the image passes in `STOA_RELEASE_VERSION`.) */
const noticePattern =
  /new URL\(\s*["'](\.\.\/\.\.\/third_party\/[^"']+)["'],\s*import\.meta\.url\s*\)/g;
/** Notices the Vite config renders for the distribution, by their path from the repository root. */
const renderedNoticePattern = /notice\(\s*["'](third_party\/[^"']+)["']\s*\)/g;

/** Sources the Server image copies into its Web build stage (`web-source`). */
export function copiedSources(dockerfile: string): string[] {
  const stage = dockerfile.split(/^FROM /m).find((block) => /\bAS web-source\b/.test(block));
  if (!stage) throw new Error("Dockerfile: no web-source stage");
  return [...stage.matchAll(/^COPY\s+(?!--)(\S+)\s+\S+\s*$/gm)].map((match) => match[1] as string);
}

/** Repository paths outside `apps/web` that the Web source imports. */
export function externalImports(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (directory: string) => {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") walk(relative);
      } else if (sourceExtensions.test(entry.name)) {
        const text = readFileSync(path.join(root, relative), "utf8");
        for (const match of text.matchAll(importPattern)) {
          const target = path.normalize(path.join(path.dirname(relative), match[1] as string));
          if (!target.startsWith(`${webRoot}/`)) found.set(target, relative);
        }
      }
    }
  };
  walk(path.join(webRoot, "src"));
  const config = path.join(webRoot, "vite.config.ts");
  const configText = readFileSync(path.join(root, config), "utf8");
  for (const match of configText.matchAll(noticePattern)) {
    const target = path.normalize(path.join(webRoot, match[1] as string));
    if (!target.startsWith(`${webRoot}/`)) found.set(target, config);
  }
  for (const match of configText.matchAll(renderedNoticePattern)) {
    found.set(match[1] as string, config);
  }
  return found;
}

/** Whether a copied source (a file, a directory or a glob) brings `target` into the image. */
export function covers(source: string, target: string): boolean {
  if (source === "." || source === "./") return true;
  if (source.includes("*")) return new Bun.Glob(source).match(target);
  return target === source || target.startsWith(`${source.replace(/\/$/, "")}/`);
}

/** Imports the Server image's Web build would not find, with the file importing each. */
export function missingFromImage(root: string): string[] {
  const sources = copiedSources(readFileSync(path.join(root, "Dockerfile"), "utf8"));
  return [...externalImports(root)]
    .filter(([target]) => !sources.some((source) => covers(source, target)))
    .map(([target, from]) => `${target} (imported by ${from})`);
}

if (import.meta.main) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const missing = missingFromImage(root);
  if (missing.length) {
    console.error(
      `The Server image's Web build does not copy these imported files; add them to the web-source stage in Dockerfile:\n${missing.map((line) => `  ${line}`).join("\n")}`,
    );
    process.exit(1);
  }
}
