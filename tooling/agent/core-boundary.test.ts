import { expect, test } from "bun:test";
import path from "node:path";
import { appImport, appPackages, coreBoundaryProblems, moduleSpecifiers } from "./core-boundary";

const root = path.resolve(import.meta.dir, "../..");

test("the Agent core imports nothing from the apps", () => {
  expect(coreBoundaryProblems(root)).toEqual([]);
});

test("every kind of import, require and module mock names its module", () => {
  const source = [
    'import a from "static";',
    'import type { B } from "type";',
    'import "side-effect";',
    'export * from "re-export";',
    'export { c } from "named-re-export";',
    'const d = await import("dynamic");',
    'const e = require("require");',
    'import f = require("import-require");',
    'vi.mock("mock", () => ({}));',
    'vi.importActual<typeof import("mock-type")>("actual");',
    '// import g from "comment";',
    "const h = \"import i from 'string'\";",
  ].join("\n");
  expect(moduleSpecifiers(source).sort()).toEqual(
    [
      "static",
      "type",
      "side-effect",
      "re-export",
      "named-re-export",
      "dynamic",
      "require",
      "import-require",
      "mock-type",
      "mock",
      "actual",
    ].sort(),
  );
});

test("an import of the Web app, an app package or a path into apps/ crosses the boundary", () => {
  const file = "packages/agent-core/src/hooks/a.ts";
  const packages = appPackages(root);
  expect(packages).toContain("@stoa/web");
  const crossing = (specifier: string) => appImport(root, file, specifier, packages);
  expect(crossing("@/agent/panels/pane-context")).not.toBeNull();
  expect(crossing("@stoa/web-agent/icons/provider-icon")).not.toBeNull();
  expect(crossing("@stoa/web/src/native-bridge")).not.toBeNull();
  expect(crossing("../../../../apps/web/src/native-bridge")).toBe("apps/web/src/native-bridge");
  expect(crossing(path.join(root, "apps/desktop/src/main.ts"))).toBe("apps/desktop/src/main.ts");
  expect(crossing("@stoa/agent-core/external-link")).toBeNull();
  expect(crossing("@stoa/webby")).toBeNull();
  expect(crossing("../external-link")).toBeNull();
  expect(crossing("@codemirror/view")).toBeNull();
});
