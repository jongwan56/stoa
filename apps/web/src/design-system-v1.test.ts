import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { list, parse } from "postcss";
import ts from "typescript-api";
import { describe, expect, test } from "vitest";

const sourceRoot = dirname(fileURLToPath(import.meta.url));
const agentCoreRoot = fileURLToPath(new URL("../../../packages/agent-core/src/", import.meta.url));
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

function implementationFiles(directory = sourceRoot): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return implementationFiles(path);
    if (!/\.(css|[jt]sx?)$/.test(entry.name) || /\.test\.[jt]sx?$/.test(entry.name)) return [];
    return [path];
  });
}

function token(name: string) {
  return tokenValues(name)[0];
}

function tokenValues(name: string) {
  return (styles.match(new RegExp(`(?<=--${name}:)[^;]+(?=;)`, "g")) ?? []).map((value) =>
    value.trim(),
  );
}

function transparentBorderClipLines(path: string, source: string): number[] {
  const lines: number[] = [];
  if (path.endsWith(".css")) {
    parse(source, { from: path }).walkDecls("background-clip", (clip) => {
      if (
        list.comma(clip.value).includes("padding-box") &&
        clip.parent?.nodes?.some(
          (declaration) =>
            declaration.type === "decl" &&
            /^border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?$/.test(
              declaration.prop,
            ) &&
            list.space(declaration.value).includes("transparent"),
        )
      ) {
        const start = clip.source?.start;
        if (!start) throw new Error(`Missing source position for ${path}: ${clip}`);
        lines.push(start.line);
      }
    });
    return lines;
  }

  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    const value = ts.isStringLiteralLike(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join(" ")
        : "";
    const clipsFill = /(?:^|[\s:])(?:bg-clip-padding|\[background-clip:padding-box\])!?(?=\s|$)/;
    const transparentBorder =
      /(?:^|[\s:])border(?:-(?:[trblxyse]|block|inline)(?:-(?:start|end))?)?-(?:transparent|\[transparent\])!?(?=\s|$)/;
    if (clipsFill.test(value) && transparentBorder.test(value)) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

/** Errors reach the Pane's reporting boundary as causes, so one formatter owns their text. */
function eagerErrorFormatting(path: string, source: string): number[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const nameOf = (node: ts.Expression) =>
    ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : "";
  const someNode = (node: ts.Node, matches: (child: ts.Node) => boolean): boolean =>
    matches(node) ||
    (ts.forEachChild(node, (child) => someNode(child, matches) || undefined) ?? false);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const { expression, arguments: args } = node;
      const name = nameOf(expression);
      const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression : null;
      const reportsError =
        (["notify", "report", "error"].includes(name) && receiver?.getText(file) !== "console") ||
        (name === "show" && receiver && /toast/i.test(receiver.getText(file)));
      if (reportsError && args[0]) {
        const causes = new Set(["cause", "error", "reason"]);
        for (let scope = node.parent; scope; scope = scope.parent) {
          if (ts.isCatchClause(scope) && scope.variableDeclaration) {
            causes.add(scope.variableDeclaration.name.getText(file));
          } else if (
            (ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)) &&
            ts.isCallExpression(scope.parent) &&
            nameOf(scope.parent.expression) === "catch" &&
            scope.parameters[0]
          ) {
            causes.add(scope.parameters[0].name.getText(file));
          }
        }
        const formatsCause = someNode(
          args[0],
          (argument) =>
            (ts.isCallExpression(argument) &&
              ["String", "toErrorMessage"].includes(nameOf(argument.expression))) ||
            (ts.isPropertyAccessExpression(argument) &&
              argument.name.text === "message" &&
              ts.isIdentifier(argument.expression) &&
              causes.has(argument.expression.text)) ||
            (ts.isTemplateExpression(argument) &&
              argument.templateSpans.some(({ expression: value }) =>
                someNode(value, (part) => ts.isIdentifier(part) && causes.has(part.text)),
              )),
        );
        if (formatsCause)
          lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

/** Plain style rules outside any `@layer`, including those inside `@media` and `@container`. */
function unlayeredRules(css: string) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: { selector: string; body: string }[] = [];
  const stack: ("layer" | "group" | "skip" | "rule")[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "{") {
      const prelude = text.slice(start, index).trim();
      const kind = /^@layer\b/.test(prelude)
        ? "layer"
        : /^@(?:media|container|supports)\b/.test(prelude)
          ? "group"
          : prelude.startsWith("@")
            ? "skip"
            : "rule";
      if (kind === "rule" && !stack.some((entry) => entry !== "group")) {
        rules.push({ selector: prelude, body: text.slice(index + 1, text.indexOf("}", index)) });
      }
      stack.push(kind);
      start = index + 1;
    } else if (character === "}") {
      stack.pop();
      start = index + 1;
    } else if (character === ";" && stack.at(-1) !== "rule") {
      start = index + 1;
    }
  }
  return rules;
}

/** Splits a selector list at its top-level commas, leaving `:is(a, b)` arguments whole. */
function selectorList(selector: string) {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of selector) {
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += character;
  }
  return [...parts, current.trim()];
}

describe("design system v1 baseline", () => {
  test("passes errors to Pane notifications without formatting the cause", () => {
    const files = [
      ...implementationFiles(join(sourceRoot, "agent")),
      ...implementationFiles(agentCoreRoot),
      ...["agent-surface", "agent-work-surface", "share-agent", "agent-choice"].map((name) =>
        join(sourceRoot, "components", `${name}.tsx`),
      ),
    ];
    const violations = files.flatMap((path) =>
      eagerErrorFormatting(path, readFileSync(path, "utf8")).map(
        (line) => `${relative(sourceRoot, path)}:${line}`,
      ),
    );
    expect(violations).toEqual([]);
  });

  test("native elements use Hint for explanations instead of browser title bubbles", () => {
    const root = join(sourceRoot, "../../..");
    const offenders: string[] = [];
    for (const path of [sourceRoot, agentCoreRoot].flatMap(implementationFiles)) {
      if (!path.endsWith(".tsx")) continue;
      const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
      function visit(node: ts.Node) {
        if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
          const tag = node.tagName.getText(file);
          // An iframe's title names its browsing context for assistive technology and browser tools.
          if (/^[a-z]/.test(tag) && tag !== "iframe") {
            for (const attribute of node.attributes.properties) {
              if (ts.isJsxAttribute(attribute) && attribute.name.getText(file) === "title") {
                const { line } = file.getLineAndCharacterOfPosition(attribute.getStart(file));
                offenders.push(`${relative(root, path)}:${line + 1}`);
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(file);
    }
    expect(offenders).toEqual([]);
  });

  test("defines the complete elevation and motion vocabulary", () => {
    // Light values come first in the file.
    expect(token("elevation-popover")).toBe(
      "0 0 0 1px #18181b14, 0 4px 8px -2px #18181b0f, 0 16px 32px -8px #18181b29",
    );
    expect(token("elevation-overlay")).toBe("0 0 0 1px #18181b14, 0 24px 64px -16px #18181b4d");
    expect(token("elevation-floating")).toBeUndefined();
    expect(token("elevation-pane")).toBe(
      "0 0 0 1px #18181b0d, 0 1px 2px #18181b0a, 0 2px 8px -2px #18181b0a",
    );
    expect(token("elevation-pane-focus")).toBe(
      "0 0 0 1px #18181b1f, 0 1px 3px #18181b14, 0 6px 16px -6px #18181b29",
    );
    expect(tokenValues("elevation-tab")).toEqual([
      "inset 0 0 0 1px #18181b12, 0 1px 2px #18181b14",
      "inset 0 0 0 1px #ffffff14, 0 1px 2px #00000099",
    ]);
    expect(token("elevation-drag")).toBe("0 0 0 1px #18181b14, 0 16px 32px -8px #18181b38");
    expect(token("elevation-tooltip")).toBe("0 4px 12px -2px #18181b40");
    expect(token("elevation-button")).toBe("0 1px 2px #18181b29, inset 0 1px 0 #ffffff1f");
    expect(tokenValues("elevation-control")).toEqual([
      "inset 0 0 0 1px #18181b1a, 0 1px 2px #18181b0d",
      "inset 0 0 0 1px #ffffff1a, 0 1px 2px #00000066",
    ]);
    expect(tokenValues("elevation-tree-selection")).toEqual([
      "inset 0 0 0 1px #18181b0f",
      "inset 0 0 0 1px #ffffff0f",
    ]);
    expect(token("motion-instant")).toBe("100ms");
    expect(token("motion-fast")).toBe("150ms");
    expect(token("motion-standard")).toBe("150ms");
    expect(token("motion-layout")).toBe("300ms");
    expect(token("motion-overlay")).toBe("300ms");
    expect(token("motion-ease-emphasized")).toBe("cubic-bezier(0.19, 1, 0.22, 1)");
    expect(styles).toContain("@utility duration-overlay");
    expect(styles).toContain("--tw-duration: var(--motion-overlay)");
  });

  test("keeps control and raised selection edges inside their layout boxes", () => {
    const violations = ["button", "control", "tab", "tree-selection"].flatMap((role) => {
      const name = `elevation-${role}`;
      const values = tokenValues(name);
      expect(values, name).toHaveLength(2);
      return values.flatMap((value, index) =>
        list
          .comma(value)
          .filter(
            (layer) =>
              !list.space(layer).includes("inset") &&
              /(?:^|\s)(?:0(?:px)?\s+){3}\d*\.?\d+px(?:\s|$)/.test(layer),
          )
          .map((layer) => `--${name} (${index === 0 ? "light" : "dark"}): ${layer}`),
      );
    });
    expect(violations).toEqual([]);
  });

  test("keeps fills from clipping inside transparent borders", () => {
    const violations = [...implementationFiles(), ...implementationFiles(agentCoreRoot)].flatMap(
      (path) =>
        transparentBorderClipLines(path, readFileSync(path, "utf8")).map(
          (line) => `${relative(join(sourceRoot, "../../.."), path)}:${line}`,
        ),
    );
    expect(violations).toEqual([]);
  });

  test("rejects local elevation and numeric motion classes", () => {
    const localElevation = /(?<![\w-])(?:shadow|drop-shadow)-(?:sm|md|lg|xl|2xl|\[[^\]]+\])/g;
    const numericMotion = /(?<![\w-])duration-(?:\d+|\[(?!calc\()[^\]]+\])/g;
    const violations = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return [...source.matchAll(localElevation), ...source.matchAll(numericMotion)]
        .filter((match) => match[0] !== "duration-0")
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
    });

    expect(violations).toEqual([]);
  });

  test("keeps feature CSS on shared visual tokens", () => {
    const visualProperty =
      /^\s*((?:row-|column-)?gap|padding(?:-[\w-]+)?|margin(?:-[\w-]+)?|border-radius):\s*([^;]+);/gm;
    const violations = implementationFiles()
      .filter((path) => path.includes("/components/") && path.endsWith(".css"))
      .flatMap((path) => {
        const source = readFileSync(path, "utf8");
        const name = path.slice(sourceRoot.length + 1);
        const literalSpacing = [...source.matchAll(visualProperty)].flatMap((match) =>
          [...(match[2] ?? "").matchAll(/\b\d+(?:\.\d+)?px\b/g)]
            .filter((value) => Number.parseFloat(value[0]) !== 0)
            .map((value) => `${name}: ${match[1]}: ${value[0]}`),
        );
        const literalColors = [...source.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(
          (match) => `${name}: ${match[0]}`,
        );
        const literalShadows = [...source.matchAll(/^\s*box-shadow:\s*([^;]+);/gm)]
          .filter((match) => match[1] !== "none" && !match[1]?.startsWith("var(--"))
          .map((match) => `${name}: ${match[0].trim()}`);
        const heavyChrome = [...source.matchAll(/^\s*font-weight:\s*(?:600|650|700);/gm)].map(
          (match) => `${name}: ${match[0].trim()}`,
        );
        return [...literalSpacing, ...literalColors, ...literalShadows, ...heavyChrome];
      });

    expect(violations).toEqual([]);
  });

  test("keeps feature selection neutral and shadow utilities defined", () => {
    const git = readFileSync(new URL("./components/git-surface.tsx", import.meta.url), "utf8");
    expect(styles).not.toContain(".git-surface {");
    expect(git).toContain('"aria-pressed:bg-interactive-selected aria-pressed:text-foreground"');
    const undefinedShadows = implementationFiles().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return [...source.matchAll(/\bshadow-layer-([a-z-]+)\b/g)]
        .filter((match) => !styles.includes(`--shadow-layer-${match[1]}:`))
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0]}`);
    });
    expect(undefinedShadows).toEqual([]);
  });

  test("keeps raw controls inside approved primitive or non-interactive boundaries", () => {
    const allowedCounts = new Map([["textarea.tsx", 1]]);
    const violations = implementationFiles().flatMap((path) => {
      // Stoa's own primitives draw the native controls the rest of the app composes.
      if (!path.endsWith(".tsx") || path.startsWith(join(sourceRoot, "ui"))) return [];
      const source = readFileSync(path, "utf8");
      const matches = [...source.matchAll(/<(?:button|input|select|textarea)(?:\s|>)/g)];
      const allowed = allowedCounts.get(basename(path)) ?? 0;
      return matches
        .slice(allowed)
        .map((match) => `${path.slice(sourceRoot.length + 1)}: ${match[0].trim()}`);
    });

    expect(violations).toEqual([]);
  });

  test("keeps the icon and material contracts global", () => {
    // Translucent material belongs to shared floating primitives, never to resting surfaces.
    const translucent = implementationFiles()
      .filter((path) =>
        /backdrop-(?:blur|filter)|backdrop-filter\s*:/.test(readFileSync(path, "utf8")),
      )
      .map((path) => path.slice(sourceRoot.length + 1));
    expect(styles).toMatch(/\.lucide \{\n\s+stroke-width: 1\.75;/);
    expect(translucent.length).toBeGreaterThan(0);
    expect(translucent.filter((path) => !path.startsWith("ui/"))).toEqual([]);
  });

  test("keeps element type and icon defaults under the utility layer", () => {
    // Cascade layers outrank specificity: an unlayered `button { font: inherit }` beat every
    // `text-*` and `font-*` class on Buttons, Tabs and rail rows. Element and icon defaults that
    // utilities also set belong in `@layer base`.
    const typographic =
      /(?:^|[;{\s])(?:font|font-size|font-weight|font-family|line-height|stroke-width)\s*:/;
    const bareTarget = /^(?:[a-z][a-z0-9-]*|\.lucide)$/i;
    const violations = unlayeredRules(styles)
      .filter((rule) => typographic.test(rule.body))
      .flatMap((rule) => selectorList(rule.selector))
      .filter((selector) => bareTarget.test(selector.split(/[\s>+~]+/).at(-1) ?? ""));
    expect(violations).toEqual([]);
  });
});
