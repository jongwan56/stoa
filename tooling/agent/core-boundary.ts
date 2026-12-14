import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The compiler API reads imports; the native compiler (`typescript`) has none to call.
import ts from "typescript-api";

/**
 * The Agent core (`packages/agent-core`) is the Agent Pane's logic; the apps build on it and it
 * reads none of them. Its sources and tests may not name the Web app's `@/` alias, the former
 * `@stoa/web-agent` alias, a workspace package in `apps/` or a path into `apps/`, in a static,
 * type or dynamic import, a re-export, a `require` or a Vitest module mock. What only the Web app
 * has, the Web hands to the Agent core's `stoa` modules.
 */
export const coreDirectory = "packages/agent-core";
const code = /\.[cm]?[jt]sx?$/;
/** The module specifiers Vitest's module mocks name, after any type argument. */
const mockedModule =
  /\bvi\.(?:mock|doMock|unmock|doUnmock|importActual|importMock)\s*(?:<[^<>]*>)?\s*\(\s*(["'])([^"'\n]*)\1/g;

/** Every module a source file names: imports of any kind, re-exports, requires, references and
 * Vitest module mocks. Comments and strings are not imports. */
export function moduleSpecifiers(source: string): string[] {
  const { importedFiles, referencedFiles } = ts.preProcessFile(source, true, true);
  return [
    ...importedFiles.map((file) => file.fileName),
    ...referencedFiles.map((file) => file.fileName),
    ...[...source.matchAll(mockedModule)].map((match) => match[2] ?? ""),
  ];
}

/** Names of the workspace packages in `apps/`. */
export function appPackages(root: string): string[] {
  const apps = path.join(root, "apps");
  return readdirSync(apps, { withFileTypes: true }).flatMap((entry) => {
    const manifest = path.join(apps, entry.name, "package.json");
    if (!entry.isDirectory() || !existsSync(manifest)) return [];
    const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
    return name ? [name] : [];
  });
}

/** Why `specifier`, named by the repository file `file`, reaches into an app, or null. */
export function appImport(
  root: string,
  file: string,
  specifier: string,
  packages: readonly string[],
): string | null {
  if (specifier === "@" || specifier.startsWith("@/")) return "the Web app's `@/` alias";
  if (specifier === "@stoa/web-agent" || specifier.startsWith("@stoa/web-agent/"))
    return "the Web app's Agent Pane, by its former alias";
  const app = packages.find((name) => specifier === name || specifier.startsWith(`${name}/`));
  if (app) return `the ${app} app`;
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
    const target = path.resolve(root, path.dirname(file), specifier);
    const relative = path.relative(root, target).split(path.sep).join("/");
    if (relative === "apps" || relative.startsWith("apps/")) return relative;
  }
  return null;
}

/** Agent core files, tracked or new, by repository path. */
function coreFiles(root: string): string[] {
  const listed = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", coreDirectory],
    { cwd: root, encoding: "utf8" },
  );
  if (listed.status !== 0) throw new Error(listed.stderr);
  return listed.stdout
    .split("\0")
    .filter((file) => code.test(file) && existsSync(path.join(root, file)))
    .sort();
}

export function coreBoundaryProblems(root: string): string[] {
  const packages = appPackages(root);
  return coreFiles(root).flatMap((file) =>
    moduleSpecifiers(readFileSync(path.join(root, file), "utf8")).flatMap((specifier) => {
      const reason = appImport(root, file, specifier, packages);
      return reason ? [`${file} imports "${specifier}" (${reason})`] : [];
    }),
  );
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const problems = coreBoundaryProblems(root);
  if (problems.length) {
    console.error(
      `The Agent core must not import the apps:\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
    process.exit(1);
  }
  console.log(`The Agent core (${coreDirectory}) imports nothing from apps/.`);
}
