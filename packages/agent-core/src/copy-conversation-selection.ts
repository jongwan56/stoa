import { CODE_TAIL_BREAKS, COPY_ATTR } from "@stoa/agent-core/assistant-selection-copy/markup";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import {
  type ClipboardText,
  codeClipboardText,
  markdownClipboardText,
} from "./conversation-clipboard";

const messageSelector = '[data-testid="assistant-message"]';
const scrollSelector = '[data-testid="agent-chat-scroll"]';
const ignore = `[${COPY_ATTR.ignore}]`;
const pre = `pre,[${COPY_ATTR.tag}="pre"]`;
const code = `${pre},code,[${COPY_ATTR.tag}="code"]`;
const image = `img,[${COPY_ATTR.tag}="img"]`;

const tableTags = new Set(["table", "thead", "tbody", "tr", "th", "td"]);
const tags = new Set([
  "a",
  "p",
  "blockquote",
  "br",
  "code",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "img",
  "li",
  "ol",
  "ul",
  "strong",
  "em",
  "s",
  "del",
  "input",
  ...tableTags,
]);
const block = new Set(["li", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6"]);
const selfClosing = new Set(["input", "br", "hr", "img"]);

function representation(element: Element) {
  const tag = element.getAttribute(COPY_ATTR.tag) ?? element.localName;
  return tags.has(tag) ? tag : "";
}

function rangeWithin(selection: Range, element: Element) {
  const within = element.ownerDocument.createRange();
  within.selectNodeContents(element);
  if (selection.compareBoundaryPoints(Range.START_TO_START, within) > 0)
    within.setStart(selection.startContainer, selection.startOffset);
  if (selection.compareBoundaryPoints(Range.END_TO_END, within) < 0)
    within.setEnd(selection.endContainer, selection.endOffset);
  return within;
}

function sliceCharacters(node: Text, range: Range) {
  if (!range.intersectsNode(node)) return "";
  const left = range.startContainer === node ? range.startOffset : 0;
  const right = range.endContainer === node ? range.endOffset : node.length;
  return node.data.slice(left, right);
}

function* selectedText(root: Node, range: Range, includeIgnored = false): Generator<string> {
  if (root instanceof Text) {
    const value = sliceCharacters(root, range);
    if (value && (includeIgnored || !root.parentElement?.closest(ignore))) yield value;
    return;
  }
  const cursor = range.startContainer.ownerDocument?.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = cursor?.nextNode(); node; node = cursor?.nextNode()) {
    if (node instanceof Text && (includeIgnored || !node.parentElement?.closest(ignore))) {
      const value = sliceCharacters(node, range);
      if (value) yield value;
    }
  }
}

function containsSelection(root: Node, range: Range, includeIgnored = false) {
  if (range.collapsed) return false;
  for (const _value of selectedText(root, range, includeIgnored)) return true;
  const anchor = root instanceof Element ? root : root.parentElement;
  if (!anchor?.querySelectorAll) return false;
  const voids = `${image},[${COPY_ATTR.tag}="br"],[${COPY_ATTR.tag}="hr"]`;
  return Array.from(anchor.querySelectorAll(voids)).some(
    (node) => range.intersectsNode(node) && (includeIgnored || !node.closest(ignore)),
  );
}

function staysInsideMarkup(range: Range, element: Element) {
  const beforeSelection = range.comparePoint(element, 0) < 0;
  return beforeSelection && range.comparePoint(element, element.childNodes.length) > 0;
}

function edgeHasSelection(
  range: Range,
  element: Element,
  outside: boolean,
  includeIgnored = false,
) {
  const content = element.ownerDocument.createRange();
  content.selectNodeContents(element);
  const left = range.compareBoundaryPoints(Range.START_TO_START, content);
  const right = range.compareBoundaryPoints(Range.END_TO_END, content);
  const origin = outside ? range : content;
  const boundary = outside ? content : range;
  if (outside ? left < 0 : left > 0) {
    const before = origin.cloneRange();
    before.setEnd(boundary.startContainer, boundary.startOffset);
    if (containsSelection(before.commonAncestorContainer, before, includeIgnored)) return true;
  }
  if (outside ? right > 0 : right < 0) {
    const after = origin.cloneRange();
    after.setStart(boundary.endContainer, boundary.endOffset);
    return containsSelection(after.commonAncestorContainer, after, includeIgnored);
  }
  return false;
}

function hasMarker(range: Range, item: Element) {
  const marker = item.querySelector(`:scope > [${COPY_ATTR.listMarker}]`);
  if (!marker)
    return item.localName === "li" && range.startContainer === item && !range.startOffset;
  if (!range.intersectsNode(marker)) return false;
  const selected = rangeWithin(range, marker);
  return containsSelection(marker, selected, true);
}

function listItems(list: Element) {
  return Array.from(list.children).filter((child) => representation(child) === "li");
}

function listSelection(range: Range, item: Element) {
  return (
    range.intersectsNode(item) &&
    (item.contains(range.startContainer) ||
      item.contains(range.endContainer) ||
      !edgeHasSelection(range, item, false, true))
  );
}

function keepsMarkup(source: Element, tag: string, range: Range) {
  if (tag === "p" || tag === "img" || tableTags.has(tag)) return true;
  if (tag === "ul" || tag === "ol") {
    return listItems(source).some(
      (item) =>
        listSelection(range, item) &&
        (hasMarker(range, item) || !edgeHasSelection(range, item, false, true)),
    );
  }
  if (tag === "li") {
    if (hasMarker(range, source)) return true;
    if (
      source.localName === "li" &&
      range.startContainer !== source &&
      source.contains(range.startContainer)
    )
      return false;
    return !edgeHasSelection(range, source, false, true);
  }
  if (staysInsideMarkup(range, source)) return false;
  return (
    tag === "pre" ||
    Boolean(tag === "code" && source.closest(pre)) ||
    !edgeHasSelection(range, source, false)
  );
}

function originalImageUrl(source: Element) {
  const stored = source.getAttribute(COPY_ATTR.src);
  if (stored !== null) return stored;
  const url = source.getAttribute("src") ?? "";
  const sourceMap = source
    .closest(`[${COPY_ATTR.imageSources}]`)
    ?.getAttribute(COPY_ATTR.imageSources);
  if (sourceMap) {
    try {
      const restored: unknown = JSON.parse(sourceMap)?.[url];
      if (typeof restored === "string") return restored;
    } catch {
      // A malformed preview mapping does not change the image's own source.
    }
  }
  return url;
}

function firstNumber(list: Element) {
  return Number(list.getAttribute(COPY_ATTR.listStart) ?? list.getAttribute("start") ?? 1);
}

function projectNode(node: Node, range: Range, into: Node): void {
  if (!range.intersectsNode(node)) return;
  const document = range.startContainer.ownerDocument;
  if (!document) return;
  if (node instanceof Text) {
    const selected = sliceCharacters(node, range);
    if (selected) into.appendChild(document.createTextNode(selected));
    return;
  }
  if (!(node instanceof Element) || node.matches(ignore)) return;

  const original = representation(node);
  const tag =
    original && keepsMarkup(node, original, range) ? original : block.has(original) ? "p" : "";
  if (!tag) {
    for (const child of node.childNodes) projectNode(child, range, into);
    return;
  }

  const semantic = document.createElement(tag);
  if (!selfClosing.has(tag))
    for (const child of node.childNodes) projectNode(child, range, semantic);
  switch (tag) {
    case "a":
      for (const attr of ["href", "title"]) {
        const value = node.getAttribute(attr);
        if (value !== null) semantic.setAttribute(attr, value);
      }
      break;
    case "img":
      semantic.setAttribute("src", originalImageUrl(node));
      semantic.setAttribute(
        "alt",
        node.getAttribute(COPY_ATTR.alt) ?? node.getAttribute("alt") ?? "",
      );
      break;
    case "ol": {
      const first = listItems(node).findIndex((item) => listSelection(range, item));
      semantic.setAttribute("start", String(firstNumber(node) + Math.max(first, 0)));
      break;
    }
    case "li": {
      const list = node.parentElement;
      if (list && representation(list) === "ol")
        semantic.setAttribute("value", String(firstNumber(list) + listItems(list).indexOf(node)));
      break;
    }
    case "pre": {
      const language = node.getAttribute(COPY_ATTR.language);
      const body = semantic.querySelector(":scope > code");
      if (language && body) body.className = `language-${language}`;
      break;
    }
    case "th":
    case "td": {
      const align = node.getAttribute(COPY_ATTR.align) ?? (node as HTMLElement).style.textAlign;
      if (align) semantic.setAttribute("align", align);
      break;
    }
    case "input":
      semantic.setAttribute("type", "checkbox");
      if (
        node.getAttribute(COPY_ATTR.checked) === "true" ||
        (node instanceof HTMLInputElement && node.checked)
      )
        semantic.setAttribute("checked", "");
      break;
  }
  into.appendChild(semantic);
}

function intentRange(range: Range) {
  const start =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const preview = start?.closest(image);
  if (!preview || preview.contains(range.endContainer)) return range;
  const selected = rangeWithin(range, preview);
  if (Array.from(selectedText(preview, selected, true)).length) return range;
  const body = range.cloneRange();
  body.setStartAfter(preview);
  return body;
}

function messageFor(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(messageSelector) ?? null;
}

function copyScope(range: Range): Element[] {
  const first = messageFor(range.startContainer);
  const last = messageFor(range.endContainer);
  if (!first || !last) return [];
  if (first === last) return [first];
  const transcript = first.closest(scrollSelector);
  const id = first.closest("[data-message-id]")?.getAttribute("data-message-id");
  if (!transcript || !id || last.closest(scrollSelector) !== transcript) return [];
  if (last.closest("[data-message-id]")?.getAttribute("data-message-id") !== id) return [];
  const blocks = Array.from(transcript.querySelectorAll(messageSelector)).filter(
    (node) =>
      node.closest("[data-message-id]")?.getAttribute("data-message-id") === id &&
      range.intersectsNode(node),
  );
  return blocks;
}

function rawCode(range: Range, region: Element): ClipboardText | null {
  for (const endpoint of [range.startContainer, range.endContainer]) {
    const parent = endpoint instanceof Element ? endpoint : endpoint.parentElement;
    const target = parent?.closest(code);
    if (!target || parent?.closest(ignore) || !region.contains(target)) continue;
    const fence = target.closest(pre);
    const bounds = fence ?? target;
    if (edgeHasSelection(range, bounds, true, true)) continue;
    const extracted = [...selectedText(bounds, range)].join("").replace(CODE_TAIL_BREAKS, "");
    if (extracted)
      return codeClipboardText(extracted, {
        language: fence?.getAttribute(COPY_ATTR.language),
        block: fence !== null && extracted.includes("\n"),
      });
  }
  return null;
}

const markdown = new TurndownService({
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  emDelimiter: "_",
  strongDelimiter: "**",
});
markdown.use(gfm);
markdown.addRule("preserveCellContents", {
  filter: ["th", "td"],
  replacement(content, cell) {
    const start = cell.previousSibling ? " " : "| ";
    return `${start}${content.replace(/\|/g, "\\|")} |`;
  },
});
// A table row stays on one line, so a line break in a cell is written as the Pane reads it there.
markdown.addRule("cellLineBreak", {
  filter: (node) => node.nodeName === "BR" && node.closest("th,td") !== null,
  replacement: () => "<br>",
});
markdown.addRule("strikethrough", {
  filter: ["del", "s"],
  replacement: (contents) => `~~${contents}~~`,
});
markdown.addRule("nativeListText", {
  filter: "li",
  replacement(content, item, options) {
    const number = item.getAttribute("value");
    const marker = number === null ? options.bulletListMarker : `${number}.`;
    const lines = content.replace(/^\n+/, "").replace(/\n+$/, "\n").split("\n");
    return `${marker} ${lines.map((part, index) => (index && part ? `    ${part}` : part)).join("\n")}\n`;
  },
});

function normalizeTables(root: Element) {
  for (const table of root.querySelectorAll("table")) {
    const width = table.querySelectorAll("thead th").length;
    const rows = [...table.querySelectorAll("tbody tr")];
    if (width > 0 && rows.every((row) => row.children.length <= width)) continue;
    const selected: (ChildNode | string)[] = [];
    for (const cell of table.querySelectorAll("th,td")) {
      if (selected.length) selected.push("\n");
      selected.push(...cell.childNodes);
    }
    table.replaceWith(...selected);
  }
}

function richHtml(html: string, document: Document) {
  const root = document.createElement("div");
  root.innerHTML = html;
  const lists = [...root.querySelectorAll("ul,ol")].reverse();
  for (const list of lists) {
    const replacement = document.createDocumentFragment();
    let ordinal = list.localName === "ol" ? Number(list.getAttribute("start") ?? 1) : null;
    for (const item of [...list.children]) {
      if (item.localName !== "li") continue;
      const line = document.createElement("div");
      const nested: Node[] = [];
      line.append(ordinal === null ? "- " : `${String(ordinal++)}. `);
      let paragraphs = 0;
      for (const part of [...item.childNodes]) {
        if (part instanceof HTMLDivElement) nested.push(part);
        else if (part instanceof HTMLParagraphElement) {
          if (paragraphs++) line.append(document.createElement("br"), document.createElement("br"));
          line.append(...part.childNodes);
        } else {
          line.append(part);
        }
      }
      replacement.append(line, ...nested);
    }
    list.replaceWith(replacement);
  }
  return root.innerHTML;
}

export function createAssistantSelectionClipboardContent(
  selection: Selection | null,
): ClipboardText | null {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const selected = intentRange(selection.getRangeAt(0));
  const messages = copyScope(selected).filter((element) =>
    containsSelection(element, rangeWithin(selected, element), true),
  );
  const firstMessage = messages[0];
  if (!firstMessage) return null;

  if (messages.length === 1) {
    const code = rawCode(selected, firstMessage);
    if (code) return code;
  }

  const document = firstMessage.ownerDocument;
  const fragment = document.createElement("div");
  for (const message of messages) {
    const range = rangeWithin(selected, message);
    for (const child of message.childNodes) projectNode(child, range, fragment);
  }
  normalizeTables(fragment);
  const text = markdown.turndown(fragment.innerHTML).trim();
  if (!text) return null;
  const content = markdownClipboardText(text);
  return { ...content, html: richHtml(content.html, document) };
}
