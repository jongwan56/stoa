import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const sourceRoot = dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function implementationFiles(directory = sourceRoot): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return implementationFiles(path);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.[jt]sx?$/.test(entry.name)) return [];
    // Generated data such as SVG path commands is not styling.
    if (/\.generated\.ts$/.test(entry.name)) return [];
    return [path];
  });
}

function themeToken(name: string) {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(styles)?.[1]?.trim();
}

describe("application spacing and layout system", () => {
  test("defines named content widths and gutters", () => {
    expect([1, 2, 3, 4, 6, 8, 12].map((step) => themeToken(`spacing-${step}`))).toEqual([
      "0.25rem",
      "0.5rem",
      "0.75rem",
      "1rem",
      "1.5rem",
      "2rem",
      "3rem",
    ]);
    expect(themeToken("container-composer")).toBe("50rem");
    expect(themeToken("container-settings")).toBe("60rem");
    expect(themeToken("container-entry")).toBe("23.75rem");
    expect(themeToken("spacing-compact-gutter")).toBe("1rem");
    expect(themeToken("spacing-content-gutter")).toBe("1.5rem");
    expect(themeToken("spacing-page-gutter")).toBe("2rem");
  });

  test("keeps application spacing on the approved rhythm", () => {
    const allowedSteps = new Set(["0", "1", "2", "3", "4", "6", "8", "12"]);
    const numericSpacing = /(?<![\w-])(?:gap|[pm][trblxy]?|space-[xy])-(\d+(?:\.\d+)?)\b/g;
    const arbitrarySpacing = /(?<![\w-])(?:gap|[pm][trblxy]?|space-[xy])-\[([^\]]+)\]/g;
    const violations = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      const numeric = [...source.matchAll(numericSpacing)]
        .filter((match) => !allowedSteps.has(match[1] ?? ""))
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
      const arbitrary = [...source.matchAll(arbitrarySpacing)]
        .filter((match) => {
          const value = match[1] ?? "";
          return !value.includes("env(") && !value.includes("var(--spacing-");
        })
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
      return [...numeric, ...arbitrary];
    });

    expect(violations).toEqual([]);
  });

  test("uses named widths for primary reading and page surfaces", () => {
    const surface = readFileSync(
      new URL("./components/agent-surface.tsx", import.meta.url),
      "utf8",
    );
    const settings = readFileSync(
      new URL("./components/settings-page.tsx", import.meta.url),
      "utf8",
    );
    const screens = readFileSync(
      new URL("./workspace-shell/app-screens.tsx", import.meta.url),
      "utf8",
    );

    // The panel owns the conversation's reading width.
    expect(surface).toContain("<AgentPane");
    expect(settings).toContain("max-w-settings");
    expect(screens).toContain("max-w-entry");
  });
});
