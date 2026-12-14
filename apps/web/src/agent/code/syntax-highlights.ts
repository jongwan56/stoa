import { type HighlightToken, lightHighlightColors } from "@stoa/agent-core/highlight";
import { roleClass } from "./palette";

/**
 * Syntax coloring via the CSS Custom Highlight API (`.syntax-highlight-line::highlight(syn-*)`). Each code line holds a
 * single Text node instead of per-token `<span>` elements, avoiding thousands of DOM, layout, and
 * accessibility objects on long code blocks while painting underneath Find (`priority = 0`) and
 * native selection. Scope the paint rules to those text nodes’ line elements so other content
 * does not match the syntax pseudo-elements during a repaint.
 */

export interface LineHighlightEntry {
  textNode: Text;
  ranges: { highlight: Highlight; range: StaticRange }[];
}

const STYLE_ATTR = "data-stoa-syntax-highlights";
const roleHighlights = new Map<string, Highlight>();
let registeredIn: HighlightRegistry | null = null;
let installedDoc: Document | null = null;

/** Whether the runtime supports `CSS.highlights` with `StaticRange`. */
export function supportsCustomHighlights(): boolean {
  return (
    typeof globalThis.CSS !== "undefined" &&
    "highlights" in globalThis.CSS &&
    globalThis.CSS.highlights != null &&
    typeof globalThis.Highlight === "function" &&
    typeof globalThis.StaticRange === "function"
  );
}

/** Installs the `.syntax-highlight-line::highlight(syn-*)` stylesheet rules once per document, reading root `--syntax-*`. */
function ensureHighlightStyles(doc: Document): void {
  if (installedDoc === doc && doc.head?.querySelector(`style[${STYLE_ATTR}]`)) return;
  installedDoc = doc;
  if (!doc.head || doc.head.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTR, "");
  style.textContent = Object.keys(lightHighlightColors)
    .map((role) => `.syntax-highlight-line::highlight(syn-${role}){color:var(--syntax-${role})}`)
    .join("");
  doc.head.appendChild(style);
}

function highlightFor(roleName: string): Highlight {
  const registry = globalThis.CSS.highlights;
  if (registeredIn !== registry) {
    roleHighlights.clear();
    registeredIn = registry;
  }
  let entry = roleHighlights.get(roleName);
  if (!entry) {
    entry = new Highlight();
    // Paint beneath default-priority (0) Find highlights (`stoa-chat-find-*`).
    entry.priority = -1;
    registry.set(roleName, entry);
    roleHighlights.set(roleName, entry);
  }
  return entry;
}

/** Removes all registered syntax ranges belonging to `entry`. */
export function clearLineHighlights(entry: LineHighlightEntry | null | undefined): void {
  if (!entry || entry.ranges.length === 0) return;
  for (let i = 0; i < entry.ranges.length; i++) {
    const item = entry.ranges[i];
    if (item) item.highlight.delete(item.range);
  }
  entry.ranges.length = 0;
}

/**
 * Updates `element` to hold a single Text node with `tokens`'s concatenated text and registers
 * `StaticRange` entries in `CSS.highlights` for every styled token.
 */
export function applyLineHighlights(
  element: HTMLElement,
  tokens: readonly HighlightToken[],
  existing?: LineHighlightEntry | null,
): LineHighlightEntry {
  if (!existing) element.classList.add("syntax-highlight-line");
  ensureHighlightStyles(element.ownerDocument);
  let text = "";
  if (tokens.length === 1) {
    text = tokens[0]?.text ?? "";
  } else {
    for (let i = 0; i < tokens.length; i++) text += tokens[i]?.text ?? "";
  }

  let entry: LineHighlightEntry;
  if (existing) {
    clearLineHighlights(existing);
    if (existing.textNode.data !== text) existing.textNode.data = text;
    entry = existing;
  } else {
    element.textContent = "";
    const textNode = document.createTextNode(text);
    element.appendChild(textNode);
    entry = { textNode, ranges: [] };
  }

  let offset = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.text.length === 0) continue;
    const end = offset + token.text.length;
    const name = roleClass(token.style);
    if (name) {
      const range = new StaticRange({
        startContainer: entry.textNode,
        startOffset: offset,
        endContainer: entry.textNode,
        endOffset: end,
      });
      const highlight = highlightFor(name);
      highlight.add(range);
      entry.ranges.push({ highlight, range });
    }
    offset = end;
  }
  return entry;
}
