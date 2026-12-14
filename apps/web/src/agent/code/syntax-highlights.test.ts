// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { darkHighlightColors, lightHighlightColors } from "@stoa/agent-core/highlight";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyLineHighlights,
  clearLineHighlights,
  supportsCustomHighlights,
} from "./syntax-highlights";

class FakeHighlight extends Set<StaticRange> {
  priority = 0;
}

class FakeStaticRange {
  readonly startContainer: Node;
  readonly startOffset: number;
  readonly endContainer: Node;
  readonly endOffset: number;
  readonly collapsed: boolean;
  constructor(init: StaticRangeInit) {
    this.startContainer = init.startContainer;
    this.startOffset = init.startOffset;
    this.endContainer = init.endContainer;
    this.endOffset = init.endOffset;
    this.collapsed =
      init.startContainer === init.endContainer && init.startOffset === init.endOffset;
  }
}

describe("syntax highlights", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps root light and dark CSS palette variables and ::highlight rules aligned with highlight colors", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf(':root[data-theme="dark"]'));
    const darkBlock = css.slice(
      css.indexOf(':root[data-theme="dark"]'),
      css.indexOf(".terminal-pane:not(.agent-pane)"),
    );
    for (const [role, color] of Object.entries(lightHighlightColors)) {
      expect(rootBlock).toContain(`--syntax-${role}: ${color};`);
    }
    for (const [role, color] of Object.entries(darkHighlightColors)) {
      expect(darkBlock).toContain(`--syntax-${role}: ${color};`);
    }
  });

  it("registers single-text-node StaticRanges beneath Find priority, injects ::highlight rules, and cleans up", () => {
    const registry = new Map<string, FakeHighlight>();
    vi.stubGlobal("CSS", { highlights: registry });
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("StaticRange", FakeStaticRange);

    expect(supportsCustomHighlights()).toBe(true);

    const line = document.createElement("div");
    const entry = applyLineHighlights(line, [
      { text: "const", style: "keyword" },
      { text: " ", style: null },
      { text: "x", style: "definition" },
      { text: " = ", style: null },
      { text: "42", style: "number" },
    ]);

    const injected = document.head.querySelector("style[data-stoa-syntax-highlights]");
    expect(injected?.textContent).toContain(
      ".syntax-highlight-line::highlight(syn-keyword){color:var(--syntax-keyword)}",
    );
    expect(injected?.textContent).toContain("::highlight(syn-number){color:var(--syntax-number)}");

    expect(line.classList.contains("syntax-highlight-line")).toBe(true);
    expect(line.childNodes).toHaveLength(1);
    expect(line.querySelector("span")).toBeNull();
    expect(line.textContent).toBe("const x = 42");
    expect(registry.get("syn-keyword")?.priority).toBe(-1);
    expect([...(registry.get("syn-keyword") ?? [])]).toMatchObject([
      {
        startContainer: entry.textNode,
        startOffset: 0,
        endContainer: entry.textNode,
        endOffset: 5,
      },
    ]);
    expect([...(registry.get("syn-definition") ?? [])]).toMatchObject([
      {
        startContainer: entry.textNode,
        startOffset: 6,
        endContainer: entry.textNode,
        endOffset: 7,
      },
    ]);
    expect([...(registry.get("syn-number") ?? [])]).toMatchObject([
      {
        startContainer: entry.textNode,
        startOffset: 10,
        endContainer: entry.textNode,
        endOffset: 12,
      },
    ]);

    // Updating reuses the exact Text node and replaces old ranges without leaking.
    const sameNode = entry.textNode;
    applyLineHighlights(line, [{ text: "let", style: "keyword" }], entry);
    expect(entry.textNode).toBe(sameNode);
    expect(line.textContent).toBe("let");
    expect(registry.get("syn-definition")?.size).toBe(0);
    expect(registry.get("syn-number")?.size).toBe(0);
    expect([...(registry.get("syn-keyword") ?? [])]).toMatchObject([
      { startOffset: 0, endOffset: 3 },
    ]);

    clearLineHighlights(entry);
    expect(registry.get("syn-keyword")?.size).toBe(0);
  });
});
