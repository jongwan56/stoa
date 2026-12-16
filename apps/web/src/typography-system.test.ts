import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { cn } from "./lib/utils";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const sarasaFontCss = readFileSync(
  new URL("./assets/fonts/sarasa-term-k-nerd-regular.css", import.meta.url),
  "utf8",
);
const terminal = readFileSync(
  new URL("./components/terminal-surface.tsx", import.meta.url),
  "utf8",
);
const sourceRoot = dirname(fileURLToPath(import.meta.url));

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

describe("application typography system", () => {
  test("defines the semantic interface scale", () => {
    expect(themeToken("text-caption")).toBe("0.75rem");
    expect(themeToken("text-meta")).toBe("0.8125rem");
    expect(themeToken("text-description")).toBe("0.875rem");
    expect(themeToken("text-detail")).toBe("0.875rem");
    expect(themeToken("text-ui")).toBe("0.875rem");
    expect(themeToken("text-draft")).toBe("1rem");
    expect(themeToken("text-title")).toBe("0.9375rem");
    expect(themeToken("text-heading")).toBe("1.375rem");
    expect(themeToken("text-display")).toBe("1.875rem");
    expect(themeToken("font-weight-normal")).toBe("430");
    // Controls read 13px on the desktop layout and 14px on compact or touch screens, matching body
    // text and staying below 15px titles.
    expect(themeToken("text-control")).toBe("var(--control-text-size)");
    expect(themeToken("control-text-size")).toBe("0.8125rem");
    expect(styles).toMatch(
      /@media \(width < 1024px\), \(pointer: coarse\) \{\n {2}:root \{[^}]*--control-text-size: 0\.875rem;\n {4}--control-text-leading: 1\.25rem;/,
    );
  });

  test("sets every role on a whole-pixel line box", () => {
    // Fractional line boxes (19.5px, 20.3px) blur baselines; roles carry rem leading in 1px steps.
    const leading = [...styles.matchAll(/--text-[a-z-]+--line-height:\s*([^;]+);/g)].map(
      (match) => match[1] ?? "",
    );
    expect(leading.length).toBeGreaterThan(10);
    for (const value of leading) {
      if (value === "1" || value.startsWith("var(")) continue;
      const pixels = Number.parseFloat(value) * 16;
      expect(value.endsWith("rem") && Number.isInteger(pixels), value).toBe(true);
    }
  });

  test("merges every size token as a font size, not a text color", () => {
    // `--text-meta` is a size; `--text-meta--line-height` belongs to it.
    const sizes = [...styles.matchAll(/^\s*--text-([a-z]+(?:-[a-z]+)*):/gm)].map(
      (match) => match[1],
    );
    expect(sizes).toEqual(expect.arrayContaining(["caption", "code"]));
    for (const size of sizes) {
      expect(cn("text-foreground", `text-${size}`)).toBe(`text-foreground text-${size}`);
      expect(cn("text-caption", `text-${size}`)).toBe(`text-${size}`);
    }
  });

  test("keeps Pretendard for UI and Sarasa for code and terminals", () => {
    expect(styles).toContain('@import "./assets/fonts/sarasa-term-k-nerd-regular.css";');
    expect(styles).toContain('"Sarasa Term K Nerd Font"');
    expect(styles).toContain('"Pretendard Variable"');
    expect(terminal).toContain("font-[family-name:var(--terminal-font-family)]");

    const faces = sarasaFontCss.match(/@font-face\s*\{[^}]+\}/g) ?? [];
    expect(faces.length).toBeGreaterThan(10);
    for (const face of faces) {
      expect(face).toContain('font-family: "Sarasa Term K Nerd Font"');
      expect(face).toContain("font-display: swap;");
      expect(face).toContain("unicode-range:");
      const src = /url\("([^"]+)"\)/.exec(face)?.[1];
      expect(src).toBeTruthy();
      expect(existsSync(new URL(`./assets/fonts/${src}`, import.meta.url)), src).toBe(true);
    }
  });

  test("keeps implementation typography on semantic roles", () => {
    const legacySize =
      /\btext-(?:xs|sm|base|lg|xl|2xl|3xl)\b|text-\[(?:\d*\.\d+|\d+)(?:px|rem|em)\]/g;
    const literalLeading =
      /\bleading-(?:none\b|tight\b|snug\b|normal\b|relaxed\b|loose\b|\[(?:\d*\.\d+|\d+)\])/g;
    const literalCssTypography =
      /(?<![-\w])(?:(?:font-size|line-height):\s*(?:\d*\.\d+|\d+)(?:px|rem|em)?\s*;|font:\s*(?:\d*\.\d+|\d+)(?:px|rem|em))/g;
    const violations = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return [
        ...source.matchAll(legacySize),
        ...source.matchAll(literalLeading),
        ...source.matchAll(literalCssTypography),
      ]
        .map((match) => match[0])
        .map((value) => `${path.slice(sourceRoot.length + 1)}: ${value}`);
    });

    expect(violations).toEqual([]);
  });

  test("keeps implementation weights at 600 or lighter", () => {
    // Text reads at 430 and 500; titles and headings may take 600. Bold and heavier never appear.
    const heavyWeight = /\bfont-(?:bold|extrabold|black)\b|\bfont-\[(?:[7-9]\d\d)\]/g;
    const violations = implementationFiles().flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(heavyWeight)].map(
        (match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`,
      ),
    );

    expect(violations).toEqual([]);
  });
});
