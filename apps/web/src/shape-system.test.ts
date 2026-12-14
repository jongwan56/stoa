import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const sourceRoot = dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const design = readFileSync(new URL("../../../DESIGN.md", import.meta.url), "utf8");
const shapeRows = design.split("## Shapes\n")[1]?.split("\n## ")[0]?.split("\n") ?? [];

function implementationFiles(directory = sourceRoot): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return implementationFiles(path);
    if (!/\.(css|tsx?)$/.test(entry.name) || /\.test\.[jt]sx?$/.test(entry.name)) return [];
    return [path];
  });
}

function themeToken(name: string) {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(styles)?.[1]?.trim();
}

describe("application shape system", () => {
  test("defines the refined round scale without computed intermediate radii", () => {
    expect(themeToken("radius")).toBe("0.5rem");
    expect(themeToken("radius-sm")).toBe("0.375rem");
    expect(themeToken("radius-md")).toBe("var(--radius)");
    expect(themeToken("radius-lg")).toBe("0.625rem");
    expect(themeToken("radius-xl")).toBe("0.75rem");
    expect(themeToken("radius-2xl")).toBe("1rem");
    expect(themeToken("radius-3xl")).toBe("1.25rem");
    expect(themeToken("radius-4xl")).toBe("1.5rem");
    for (const role of ["sm", "md", "lg", "xl", "2xl", "3xl", "4xl"]) {
      const token = themeToken(role === "md" ? "radius" : `radius-${role}`);
      expect(token).toMatch(/^\d+(?:\.\d+)?rem$/);
      const pixels = Number.parseFloat(token ?? "") * 16;
      expect(shapeRows.find((row) => row.startsWith(`| \`${role}\` |`))).toContain(
        `| ${pixels}px |`,
      );
    }

    // Controls are 8px rounded rectangles on the desktop layout and pills on compact or touch
    // screens, switched in one place.
    expect(themeToken("radius-control")).toBe("var(--control-radius)");
    expect(themeToken("control-radius")).toBe("0.5rem");
    expect(styles).toMatch(
      /@media \(width < 1024px\), \(pointer: coarse\) \{\n {2}:root \{\n {4}--control-radius: 9999px;/,
    );
  });

  test("keeps implementation corners on named shape roles", () => {
    const allowed = new Set([
      "sm",
      "md",
      "lg",
      "xl",
      "2xl",
      "3xl",
      "4xl",
      "control",
      "full",
      "none",
    ]);
    const radiusClass = /(?<![\w-])rounded(?:-[trbl]{1,2})?-(\[[^\]]+\]|[a-z0-9]+)/g;
    const violations = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return [...source.matchAll(radiusClass)]
        .filter((match) => match[1] !== "[inherit]" && !allowed.has(match[1] ?? ""))
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
    });

    expect(violations).toEqual([]);
  });

  test("documents the rail and compact Workspace drawer on the shared tree row radius", () => {
    const tree = readFileSync(new URL("./components/workspace-tree.tsx", import.meta.url), "utf8");
    const sidebar = readFileSync(
      new URL("./workspace-shell/workspace-sidebar.tsx", import.meta.url),
      "utf8",
    );
    expect(sidebar).toMatch(/<WorkspaceTree\s+surface="rail"/);
    expect(sidebar).toMatch(/<WorkspaceTree\s+surface="drawer"/);
    const rowClass = /function treeRowClass\([\s\S]*?\n}/.exec(tree)?.[0] ?? "";
    const [, sharedClass] = /"(tree-target[^"]+)"/.exec(rowClass) ?? [];
    expect(sharedClass).toContain("rounded-md");
    expect(rowClass.match(/\brounded-[\w-]+/g)).toEqual(["rounded-md", "rounded-xl"]);
    expect(rowClass).toMatch(/surface === "sheet" \? "[^"]*rounded-xl/);
    const documented = shapeRows.filter((row) =>
      /compact (?:Workspace )?drawer(?:'s)? tree rows/.test(row),
    );
    expect(documented).toHaveLength(1);
    expect(documented[0]).toMatch(/^\| `md` \|/);
  });

  test("assigns overlay roles to shared primitives", () => {
    const dialog = readFileSync(new URL("./ui/dialog.tsx", import.meta.url), "utf8");
    const drawer = readFileSync(new URL("./ui/drawer.tsx", import.meta.url), "utf8");
    const menu = readFileSync(new URL("./ui/menu.tsx", import.meta.url), "utf8");
    const tooltip = readFileSync(new URL("./ui/tooltip.tsx", import.meta.url), "utf8");

    expect(dialog).toContain("rounded-2xl bg-popover");
    expect(drawer).toContain("rounded-t-3xl");
    expect(drawer).toContain("rounded-b-3xl");
    expect(menu).toContain("rounded-xl bg-popover/90");
    expect(tooltip).toContain("rounded-md bg-tooltip");
  });
});
