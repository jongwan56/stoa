import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { buttonVariants, defaultButtonTouch } from "./ui/button-variants";

const sourceRoot = dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function implementationFiles(directory = sourceRoot): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return implementationFiles(path);
    if (!/\.(css|tsx?)$/.test(entry.name) || /\.test\.[jt]sx?$/.test(entry.name)) return [];
    return [path];
  });
}

function token(name: string) {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(styles)?.[1]?.trim();
}

describe("component anatomy and state system", () => {
  test("defines shared hover, pressed, selected, focus and disabled contracts", () => {
    // A selected row reads a step stronger than the row under the pointer.
    const alpha = (name: string) => Number.parseInt(token(name)?.slice(7, 9) ?? "", 16);
    expect(alpha("interactive-selected")).toBeGreaterThan(alpha("interactive-hover"));
    expect(token("disabled-opacity")).toBe("0.48");
    expect(token("shadow-focus-inset")).toBe("inset 0 0 0 1px var(--focus)");
    expect(token("shadow-danger-inset")).toBe("inset 0 0 0 1px var(--danger)");
  });

  test("sizes Android touch targets with the responsive Web rules", () => {
    expect(styles).not.toContain('data-native-platform="android"');
  });

  test("sizes controls for touch in their own classes", () => {
    // A size that stands on its own grows to the touch target; a dense one keeps its drawn size
    // and takes presses across a hit layer the size of the touch target.
    expect(styles).toContain("@utility touch-hit");
    expect(styles).toContain("inset: min(0px, calc(50% - var(--size-touch-target) / 2));");
    expect(buttonVariants({ touch: "grow" })).toContain(
      "touch:[--button-size:var(--size-touch-target)]",
    );
    expect(buttonVariants({ touch: "reach" })).toContain("touch-hit");
    expect(
      (["default", "lg", "icon", "icon-lg", "xs", "sm", "icon-xs", "icon-sm"] as const).map(
        defaultButtonTouch,
      ),
    ).toEqual(["grow", "grow", "grow", "grow", "reach", "reach", "reach", "reach"]);
  });

  test("never sizes or draws a control from a stylesheet or from its parent", () => {
    // A stylesheet rule outranks every class a control is given, and a parent's descendant class
    // hides the size from the control, so a control's box and look are only its own classes.
    const look =
      /^(?:(?:min-|max-)?(?:width|height)|padding|margin|gap|font|border|background|color|display|flex|grid|outline|inset|top|right|bottom|left)/;
    const control =
      /(?:^|[\s>+~(,])(?:button|input|textarea|select)(?![\w-])|\[data-slot|\.icon-button/;
    const controlSlots =
      "(?:button|input|textarea|select-trigger|combobox-trigger|dropdown-menu-item|select-item|combobox-item)";
    // A control named from a parent's arbitrary, `*:` or `**:` variant.
    const reachedControl = new RegExp(
      `(?:^|[_>(,])(?:button|input|textarea|select)(?![\\w-])|data-slot=${controlSlots}\\]|\\.icon-button`,
    );
    const controlSlot = new RegExp(`^\\*{1,2}:data-\\[slot=${controlSlots}\\]:`);
    /** Each arbitrary variant that reaches into descendants, such as `[&_[data-slot=x]]:`. */
    const descendantVariants = (source: string) =>
      [...source.matchAll(/\[&[_>]/g)].flatMap((start) => {
        let depth = 0;
        for (let end = start.index; end < source.length; end++) {
          if (source[end] === "[") depth++;
          else if (source[end] === "]" && --depth === 0)
            return source[end + 1] === ":" ? [source.slice(start.index, end + 2)] : [];
        }
        return [];
      });
    const violations = implementationFiles().flatMap((path) => {
      const name = path.slice(sourceRoot.length + 1);
      const source = readFileSync(path, "utf8");
      if (!path.endsWith(".css"))
        return [
          ...descendantVariants(source).filter((variant) => reachedControl.test(variant)),
          ...source.split(/[\s"'`]+/).filter((token) => controlSlot.test(token)),
        ].map((variant) => `${name}: ${variant}`);
      const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
      return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((rule) => {
        const subjects = (rule[1] ?? "").split(",").map(
          (part) =>
            part
              .trim()
              .split(/[\s>+~]+/)
              .at(-1) ?? "",
        );
        const declarations = (rule[2] ?? "")
          .split(";")
          .map((part) => part.split(":")[0]?.trim() ?? "");
        return subjects.some((subject) => control.test(` ${subject}`)) &&
          declarations.some((property) => look.test(property))
          ? [`${name}: ${rule[1]?.trim()}`]
          : [];
      });
    });

    expect(violations).toEqual([]);
  });

  test("does not reintroduce external focus rings or selection indicators", () => {
    const violations = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      const matches = [
        ...source.matchAll(/focus-(?:visible|within):ring-(?!0\b)[^\s"']+/g),
        ...source.matchAll(/before:bg-primary/g),
      ];
      return matches.map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
    });

    expect(violations).toEqual([]);
  });

  test("assigns state ownership to shared primitives", () => {
    const button = readFileSync(new URL("./ui/button-variants.ts", import.meta.url), "utf8");
    const input = readFileSync(new URL("./ui/input.tsx", import.meta.url), "utf8");
    const textarea = readFileSync(new URL("./ui/textarea.tsx", import.meta.url), "utf8");
    const select = readFileSync(new URL("./ui/select.tsx", import.meta.url), "utf8");

    for (const field of [input, textarea, select]) {
      expect(field).toContain("bg-field");
      expect(field).toContain("hover:bg-field-hover");
      expect(field).toContain("focus-visible:border-focus");
      expect(field).toContain("focus-visible:shadow-focus-ring");
      expect(field).toContain("aria-invalid:shadow-danger-ring");
      expect(field).not.toContain("border-input");
    }
    expect(button).toContain("rounded-control");
    expect(button).toContain("focus-visible:shadow-focus-ring");
    expect(button).toContain("active:bg-interactive-pressed");
    expect(button).toContain("disabled:opacity-[var(--disabled-opacity)]");
    // The default button icon size lives in @layer base so caller `[&_svg]:size-*` overrides win.
    expect(button).not.toContain("[&_svg:not([class*='size-'])]:size-4");

    const itemTitle = readFileSync(
      new URL("./workspace-shell/item-command-menu.tsx", import.meta.url),
      "utf8",
    );
    expect(itemTitle).toContain("focus-visible:shadow-focus-inset");
  });

  test("keeps destructive color on the final confirmation action", () => {
    const menu = readFileSync(new URL("./ui/menu.tsx", import.meta.url), "utf8");
    const versions = readFileSync(
      new URL("./components/version-info.tsx", import.meta.url),
      "utf8",
    );

    expect(menu).toContain("data-[variant=destructive]:text-foreground");
    expect(menu).not.toContain("data-[variant=destructive]:text-destructive");
    expect(versions).toMatch(/versions\.host\.forceRestartAll[\s\S]*?<AlertDialog/);
    expect(versions).toContain(
      'isDestructiveMaintenance(confirmAction()) ? "destructive" : "default"',
    );
    expect(versions).toContain('action === "restartAllHosts"');
    expect(versions).toContain('action === "restartAgentHosts"');
    expect(versions).toContain('action === "restartTerminalHost"');
  });
});
