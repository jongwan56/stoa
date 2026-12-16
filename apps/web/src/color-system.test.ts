import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const mark = readFileSync(new URL("./assets/brand/mark.svg", import.meta.url), "utf8");

function tokenBlock(pattern: RegExp) {
  const block = pattern.exec(styles)?.[1];
  if (!block) throw new Error("Missing color token block");
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*(#[\da-f]+);/gi)].map((match) => [match[1], match[2]]),
  );
}

const light = tokenBlock(/:root\s*{([\s\S]*?)\n}/);
// Dark mode inherits every token it does not redefine, such as the shared tooltip pair.
const dark = {
  ...light,
  ...tokenBlock(/:root\[data-theme="dark"],[\s\S]*?\.dark\s*{([\s\S]*?)\n}/),
};
const terminalLight = tokenBlock(/\.terminal-pane:not\(\.agent-pane\)\s*{([\s\S]*?)\n}/);
const terminalDark = tokenBlock(
  /:root\[data-terminal-theme="dark"\] \.terminal-pane:not\(\.agent-pane\)\s*{([\s\S]*?)\n}/,
);

function channels(hex: string) {
  const values = hex
    .slice(1)
    .match(/../g)
    ?.map((value) => Number.parseInt(value, 16));
  if (values?.length !== 3 && values?.length !== 4) throw new Error(`Invalid color: ${hex}`);
  return values;
}

function rgb(hex: string): [number, number, number] {
  const [red = 0, green = 0, blue = 0] = channels(hex);
  return [red, green, blue];
}

/** Ink-alpha tokens are judged where they render: composited over their surface. */
function over(hex: string, background: string): [number, number, number] {
  const alpha = (channels(hex)[3] ?? 255) / 255;
  const base = rgb(background);
  return rgb(hex).map((value, index) =>
    Math.round(value * alpha + (base[index] ?? 0) * (1 - alpha)),
  ) as [number, number, number];
}

function luminance([red, green, blue]: [number, number, number]) {
  const linear = (value: number) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

function contrast(foreground: string, background: string) {
  const values = [luminance(over(foreground, background)), luminance(rgb(background))].sort(
    (a, b) => b - a,
  );
  return ((values[0] ?? 0) + 0.05) / ((values[1] ?? 0) + 0.05);
}

describe("application color system", () => {
  test("uses semantic status surfaces instead of mixing status colors at the point of use", () => {
    for (const [surface, ink] of [
      ["warning", "warning"],
      ["danger", "danger"],
      ["info", "link"],
      ["success", "success"],
    ]) {
      expect(styles).toContain(
        `--${surface}-surface: color-mix(in oklch, var(--${ink}) 10%, transparent);`,
      );
      expect(styles).toContain(`--color-${surface}-surface: var(--${surface}-surface);`);
    }

    const ink = "(?:warning|danger|link|success|destructive)";
    const opacity = new RegExp(
      `\\bbg-(?:${ink}|\\[var\\(--${ink}\\)\\]|\\(--${ink}\\))/(?:\\d+|\\[[^\\]]+\\])`,
      "g",
    );
    const mix = new RegExp(
      `color-mix\\((?:[^()]|\\([^()]*\\))*?var\\(\\s*--${ink}(?=[),\\s])`,
      "g",
    );
    const border =
      /\bborder-(?:[\w-]+-surface\b|\[var\(--[\w-]+-surface\)\]|\(--[\w-]+-surface\))/g;
    const exceptions: Record<string, RegExp> = {
      "styles.css":
        /^\s*--(?:(?:warning|danger|info|success)-surface|danger-hover|danger-pressed|shadow-danger-ring):[^;]+;/gm,
      "components/git-surface.css":
        /color-mix\(in srgb, var\(--(?:warning|success|danger)\) 14%, transparent\)/g,
      "agent/code/diff-view.tsx": /bg-(?:destructive\/35|success\/40)\b/g,
    };
    const violations: string[] = [];
    for (const root of [
      new URL("./", import.meta.url),
      new URL("../../../packages/agent-core/src/", import.meta.url),
    ]) {
      for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
        if (!/\.(?:tsx?|css)$/.test(file) || file.endsWith(".test.ts")) continue;
        const path = new URL(file, root);
        const source = readFileSync(path, "utf8");
        const exception = exceptions[file];
        const content = exception ? source.replace(exception, "") : source;
        for (const match of [
          ...content.matchAll(opacity),
          ...content.matchAll(mix),
          ...content.matchAll(border),
        ])
          violations.push(`${path.pathname} contains ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("uses the brand blue for primary actions and matches the product mark", () => {
    const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const androidColors = readFileSync(
      new URL("../../../apps/android/android/app/src/main/res/values/colors.xml", import.meta.url),
      "utf8",
    );
    const maskBlue = /rel="mask-icon"[^>]*color="(#[\da-f]+)"/i.exec(indexHtml)?.[1];
    const androidAccent = /name="accent">(#[\da-f]+)</i.exec(androidColors)?.[1];
    const tileGradient = /<linearGradient id="tile"[^>]*>([\s\S]*?)<\/linearGradient>/i.exec(
      mark,
    )?.[1];
    const tileStops = [...(tileGradient?.matchAll(/stop-color="(#[\da-f]+)"/gi) ?? [])].map(
      (match) => match[1],
    );
    expect(light.primary).toBe("#1473e6");
    expect(maskBlue).toBe(light.primary);
    expect(androidAccent).toBe(light.primary);
    expect(tileStops).toEqual(["#2d7ee6", "#0f52b8"]);
  });

  test("keeps standalone pages and native first paint on the window tone", () => {
    const read = (file: string) =>
      readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    const colors = (file: string, declarations: RegExp) =>
      Array.from(read(file).matchAll(declarations), (match) => match[1]);
    const windowTones = [light.background, dark.background];
    const firstFrame = "apps/web/index.html";
    expect(
      colors(firstFrame, /background:\s*(#[\da-f]{6});\s*color-scheme:/gi),
      firstFrame,
    ).toEqual([light.background, dark.background, dark.background]);
    expect(
      colors(
        firstFrame,
        /content="(#[\da-f]{6})" media="\(prefers-color-scheme: (?:light|dark)\)"/gi,
      ),
      firstFrame,
    ).toEqual(windowTones);
    expect(read("apps/web/public/theme-boot.js")).not.toMatch(/#[\da-f]{6}\b/i);

    for (const file of [
      "apps/desktop/start/index.html",
      "apps/web/public/launcher.html",
      "apps/web/public/native-offline.html",
    ]) {
      expect(colors(file, /--background:\s*(#[\da-f]{6});/gi), file).toEqual(windowTones);
    }

    const picker = "apps/desktop/start/daemon-picker.html";
    expect(colors(picker, /--surface:\s*(#[\da-f]{6});/gi)).toEqual([
      light["surface-raised"],
      dark["surface-raised"],
    ]);

    const desktopWindow = "apps/desktop/src-tauri/src/main_window.rs";
    const desktopTones = Array.from(
      read(desktopWindow).matchAll(
        /(?:Theme::Dark|_)\s*=>\s*Color\(0x([\da-f]{2}), 0x([\da-f]{2}), 0x([\da-f]{2}), 0xff\)/gi,
      ),
      ([, red, green, blue]) => `#${red}${green}${blue}`,
    );
    expect(desktopTones, desktopWindow).toEqual([dark.background, light.background]);

    for (const [qualifier, tone] of [
      ["values", light.background],
      ["values-night", dark.background],
    ] as const) {
      const file = `apps/android/android/app/src/main/res/${qualifier}/colors.xml`;
      expect(colors(file, /<color name="window_tone">(#[\da-f]{6})<\/color>/gi), file).toEqual([
        tone,
      ]);
    }

    const preview = "apps/server/src/host_preview.rs";
    expect(colors(preview, /--bg:(#[\da-f]{6});/gi), preview).toEqual([
      ...windowTones,
      ...windowTones,
    ]);
  });

  test("keeps resting surfaces neutral with at most a faint cool tint", () => {
    // Both themes share one zinc-like neutral: no channel strays more than 4 steps, so surfaces
    // never read as tinted. Only `brand-surface` carries the brand blue.
    for (const palette of [light, dark]) {
      for (const name of [
        "background",
        "surface",
        "surface-muted",
        "surface-raised",
        "border",
        "border-strong",
        "interactive-hover",
        "interactive-selected",
        "field",
        "input",
        "terminal",
      ]) {
        const values = rgb(palette[name] ?? "");
        expect(Math.max(...values) - Math.min(...values), name).toBeLessThanOrEqual(4);
      }
    }
  });

  test("keeps primary and body text combinations above WCAG AA", () => {
    for (const palette of [light, dark]) {
      for (const [foreground, background] of [
        ["foreground", "surface"],
        ["foreground", "background"],
        ["foreground", "surface-raised"],
        ["muted-foreground", "surface"],
        ["muted-foreground", "background"],
        ["muted-foreground", "surface-raised"],
        ["primary-foreground", "primary"],
        ["success", "surface"],
        ["warning", "surface"],
        ["danger", "surface"],
        ["warning", "background"],
        ["danger", "background"],
        ["tooltip-foreground", "tooltip"],
      ] as const) {
        expect(
          contrast(palette[foreground] ?? "", palette[background] ?? ""),
          `${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("keeps every split Pane's body at full strength", () => {
    // The focused Pane's sheet lifts with a firmer neutral ring and shadow; no Pane body fades
    // and no blue outline makes a Pane look like a focused form field.
    expect(styles).not.toContain("--pane-unfocused-opacity");
    expect(styles).not.toMatch(/\.pane-unfocused \.pane-content\s*{[^}]*opacity/);
    expect(styles).toContain("--elevation-pane-focus: 0 0 0 1px #18181b1f,");
    expect(styles).not.toMatch(/--elevation-pane-focus:[^;]*#1473e6/);
  });

  test("sets filled fields apart from the surfaces they sit on", () => {
    // Fields are fills, never dark strokes; focus adds the focus border and halo.
    for (const palette of [light, dark]) {
      for (const surface of ["surface", "surface-raised", "background"] as const) {
        expect(
          contrast(palette.field ?? "", palette[surface] ?? ""),
          `field on ${surface}`,
        ).toBeGreaterThanOrEqual(1.07);
      }
    }
  });

  test("keeps terminal text readable on the terminal surface", () => {
    for (const palette of [light, dark]) {
      for (const name of ["terminal-foreground", "terminal-muted"]) {
        expect(contrast(palette[name] ?? "", palette.terminal ?? ""), name).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    }
  });

  test("provides readable light and dark terminal palettes", () => {
    for (const palette of [terminalLight, terminalDark]) {
      expect(
        contrast(palette["terminal-foreground"] ?? "", palette.terminal ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(palette["terminal-muted"] ?? "", palette.terminal ?? ""),
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(terminalLight.terminal).toBe("#ffffff");
    expect(terminalDark.terminal).toBe(dark.surface);
    for (const name of [
      "terminal-black",
      "terminal-red",
      "terminal-green",
      "terminal-yellow",
      "terminal-blue",
      "terminal-magenta",
      "terminal-cyan",
      "terminal-white",
      "terminal-bright-black",
      "terminal-bright-red",
      "terminal-bright-green",
      "terminal-bright-yellow",
      "terminal-bright-blue",
      "terminal-bright-magenta",
      "terminal-bright-cyan",
      "terminal-bright-white",
    ]) {
      expect(
        contrast(terminalLight[name] ?? "", terminalLight.terminal ?? ""),
        name,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
