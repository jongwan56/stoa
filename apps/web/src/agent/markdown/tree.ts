import type { ASTNode } from "@stoa/agent-core/markdown-parser";

/**
 * What the renderer adds to the parsed tree before drawing it: links the Host's link recognition
 * finds in text and inline code, and which images share a line with other content.
 */

/** The text of a node and everything under it; line breaks read as spaces. */
export function extractNodeText(node: ASTNode): string {
  if (node.type === "SoftBreak" || node.type === "LineBreak") return " ";
  if (node.content !== undefined) return node.content;
  return node.children?.map(extractNodeText).join("") ?? "";
}

/** The file name a URL ends in, without its extension. */
export function filenameFromUrl(url: string): string {
  try {
    const pathname = new URL(url, "https://placeholder").pathname;
    return (pathname.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
  } catch {
    return "";
  }
}

function isImageLike(node: ASTNode): boolean {
  if (node.type === "Image") return true;
  const [only, ...rest] = node.children ?? [];
  return node.type === "Link" && only !== undefined && rest.length === 0 && isImageLike(only);
}

function stampInlineImages(node: ASTNode) {
  if (node.type === "Image") {
    node.attributes = { ...node.attributes, isInline: true };
    return;
  }
  node.children?.forEach(stampInlineImages);
}

/** Nodes whose content is one run of text, as a paragraph's is. */
const TEXT_RUNS = new Set<ASTNode["type"]>(["Paragraph", "TableHeaderCell", "TableCell"]);

/** Marks the images of paragraphs and table cells that also hold other content as inline; an image
 * alone in its paragraph or cell, or with other images only, is a block. Changes the tree in place. */
export function markInlineImages(node: ASTNode) {
  if (TEXT_RUNS.has(node.type) && node.children && !node.children.every(isImageLike))
    node.children.forEach(stampInlineImages);
  node.children?.forEach(markInlineImages);
}

/** Nodes whose text link recognition leaves alone. */
const OPAQUE = new Set(["Link", "CodeBlock", "Image"]);

function flagsOf(regex: RegExp, extra: string) {
  let flags = extra;
  if (regex.ignoreCase) flags += "i";
  if (regex.dotAll) flags += "s";
  return flags;
}

const compiledText = new WeakMap<RegExp, RegExp | null>();
const compiledCode = new WeakMap<RegExp, RegExp | null>();

function compile(regex: RegExp | null | undefined, wholeSpan: boolean): RegExp | null {
  if (!regex || regex.source.length === 0) return null;
  const cache = wholeSpan ? compiledCode : compiledText;
  if (cache.has(regex)) return cache.get(regex) ?? null;
  let compiled: RegExp | null;
  try {
    compiled = wholeSpan
      ? new RegExp(`^(?:${regex.source})$`, flagsOf(regex, ""))
      : new RegExp(regex.source, flagsOf(regex, "g"));
  } catch {
    compiled = null;
  }
  cache.set(regex, compiled);
  return compiled;
}

const recognizedLink = (child: ASTNode, url: string): ASTNode => ({
  type: "Link",
  attributes: { url, recognizedLink: "true" },
  children: [child],
});

function transform(node: ASTNode, textRegex: RegExp | null, codeRegex: RegExp | null): ASTNode[] {
  if (OPAQUE.has(node.type)) return [node];
  if (node.type === "Code") {
    const content = (node.children ?? []).map((child) => child.content ?? "").join("");
    return content.length > 0 && codeRegex?.test(content)
      ? [recognizedLink(node, content)]
      : [node];
  }
  if (node.type === "Text") {
    if (!textRegex) return [node];
    const content = node.content ?? "";
    const result: ASTNode[] = [];
    let offset = 0;
    textRegex.lastIndex = 0;
    for (const match of content.matchAll(textRegex)) {
      const start = match.index ?? 0;
      const matched = match[0];
      if (matched.length === 0) continue;
      if (start > offset) result.push({ ...node, content: content.slice(offset, start) });
      result.push(recognizedLink({ ...node, content: matched }, matched));
      offset = start + matched.length;
    }
    if (offset === 0) return [node];
    if (offset < content.length) result.push({ ...node, content: content.slice(offset) });
    return result;
  }
  if (!node.children || node.children.length === 0) return [node];
  const children = transformChildren(node.children, textRegex, codeRegex);
  return [children === node.children ? node : { ...node, children }];
}

// The same array when no child changed, so untouched subtrees are not copied.
function transformChildren(
  children: ASTNode[],
  textRegex: RegExp | null,
  codeRegex: RegExp | null,
): ASTNode[] {
  let result: ASTNode[] | null = null;
  children.forEach((child, index) => {
    const transformed = transform(child, textRegex, codeRegex);
    const unchanged = transformed.length === 1 && transformed[0] === child;
    if (result === null) {
      if (unchanged) return;
      result = children.slice(0, index);
    }
    result.push(...transformed);
  });
  return result ?? children;
}

/** the Host's link recognition: its text pattern's matches in plain text, and inline code whose whole
 * text its inline-code pattern matches, become links marked `recognizedLink`. Existing links, code
 * blocks and images stay as they are. */
export interface LinkRecognition {
  text?: RegExp | null;
  inlineCode?: RegExp | null;
}

export function recognizeTextLinks(ast: ASTNode, recognition: LinkRecognition = {}): ASTNode {
  const textRegex = compile(recognition.text, false);
  const codeRegex = compile(recognition.inlineCode, true);
  if (!textRegex && !codeRegex) return ast;
  return transform(ast, textRegex, codeRegex)[0] ?? ast;
}

function sameAttributes(left: ASTNode["attributes"], right: ASTNode["attributes"]): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const names = Object.keys(left) as (keyof NonNullable<ASTNode["attributes"]>)[];
  return (
    names.length === Object.keys(right).length && names.every((name) => left[name] === right[name])
  );
}

/**
 * `next` with every part that reads the same as in `previous` replaced by that part of `previous`,
 * so a document parsed again as an answer streams in keeps the nodes of the blocks that did not
 * change, and their drawing is left alone. Nodes are compared at the same place.
 */
export function keepUnchanged(previous: ASTNode | null, next: ASTNode): ASTNode {
  if (!previous || previous === next) return next;
  if (
    previous.type !== next.type ||
    previous.content !== next.content ||
    !sameAttributes(previous.attributes, next.attributes)
  )
    return next;
  const before = previous.children;
  const after = next.children;
  if (!before || !after) return before === after ? previous : next;
  let same = before.length === after.length;
  const children = after.map((child, index) => {
    const kept = keepUnchanged(before[index] ?? null, child);
    if (kept !== before[index]) same = false;
    return kept;
  });
  return same ? previous : { ...next, children };
}
