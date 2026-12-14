import {
  IterMode,
  NodeProp,
  type Parser,
  Tree,
  type TreeBuffer,
  type TreeCursor,
  TreeFragment,
} from "@lezer/common";
import { getStyleTags } from "@lezer/highlight";
import { getLanguageForFile } from "./parsers.js";
import { staticSyntaxHighlighter } from "./syntax-roles.js";
import type { HighlightStyle, HighlightToken } from "./types.js";

/** Smaller leaf buffers let incremental appends reuse most of the tree while streaming. */
const STREAMING_BUFFER_LENGTH = 256;
const streamingParsers = new WeakMap<Parser, Parser>();

function streamingParserOf(parser: Parser): Parser {
  const cached = streamingParsers.get(parser);
  if (cached) return cached;
  const configurable = parser as Parser & {
    configure?: (config: { bufferLength?: number }) => Parser;
  };
  const configured =
    typeof configurable.configure === "function"
      ? configurable.configure({ bufferLength: STREAMING_BUFFER_LENGTH })
      : parser;
  streamingParsers.set(parser, configured);
  return configured;
}

/**
 * Walks only the `[from, to]` slice of a Lezer syntax tree using `IterMode.IncludeAnonymous` and
 * `cursor.childAfter(from)` so earlier balanced subtrees and buffers are skipped in O(log N)
 * without calling `@lezer/common`'s `hasChild()` closure scan.
 */
function walkHighlightRange(
  cursor: TreeCursor,
  rangeFrom: number,
  rangeTo: number,
  inheritedClass: string,
  parentClass: string,
  startSpan: (pos: number, cls: string) => void,
) {
  const { type, from: start, to: end } = cursor;
  if (start >= rangeTo || end <= rangeFrom) return;
  let cls = parentClass;
  if (!type.isAnonymous) {
    cls = inheritedClass;
    const rule = getStyleTags(cursor);
    if (rule) {
      const tagCls = staticSyntaxHighlighter.style(rule.tags);
      if (tagCls) {
        cls = cls ? `${cls} ${tagCls}` : tagCls;
        if (rule.inherit) inheritedClass = inheritedClass ? `${inheritedClass} ${tagCls}` : tagCls;
      }
      startSpan(Math.max(rangeFrom, start), cls);
      if (rule.opaque) return;
    } else {
      startSpan(Math.max(rangeFrom, start), cls);
    }
  }
  const mounted = cursor.tree?.prop(NodeProp.mounted);
  if (mounted?.overlay) {
    const firstOverlay = mounted.overlay[0];
    if (!firstOverlay) return;
    const inner = cursor.node.enter(firstOverlay.from + start, 1);
    const hasChild = cursor.firstChild();
    for (let i = 0, pos = start; ; i++) {
      const next = i < mounted.overlay.length ? mounted.overlay[i] : null;
      const nextPos = next ? next.from + start : end;
      const subFrom = Math.max(rangeFrom, pos);
      const subTo = Math.min(rangeTo, nextPos);
      if (subFrom < subTo && hasChild) {
        while (cursor.from < subTo) {
          walkHighlightRange(cursor, subFrom, subTo, inheritedClass, cls, startSpan);
          startSpan(Math.min(subTo, cursor.to), cls);
          if (cursor.to >= nextPos || !cursor.nextSibling()) break;
        }
      }
      if (!next || nextPos > rangeTo) break;
      pos = next.to + start;
      if (pos > rangeFrom && inner) {
        walkHighlightRange(
          inner.cursor(IterMode.IncludeAnonymous),
          Math.max(rangeFrom, next.from + start),
          Math.min(rangeTo, pos),
          "",
          "",
          startSpan,
        );
        startSpan(Math.min(rangeTo, pos), cls);
      }
    }
    if (hasChild) cursor.parent();
  } else if (cursor.childAfter(rangeFrom)) {
    if (mounted) inheritedClass = "";
    do {
      if (cursor.from >= rangeTo) break;
      walkHighlightRange(cursor, rangeFrom, rangeTo, inheritedClass, cls, startSpan);
      startSpan(Math.min(rangeTo, cursor.to), cls);
    } while (cursor.nextSibling());
    cursor.parent();
  }
}

function highlightSlice(code: string, tree: Tree, from: number, to: number): HighlightToken[][] {
  let line: HighlightToken[] = [];
  const lines: HighlightToken[][] = [line];
  let offset = from;
  let newline = code.indexOf("\n", offset);
  const write = (endOffset: number, style: HighlightStyle | null) => {
    while (offset < endOffset) {
      if (offset === newline) {
        offset++;
        newline = code.indexOf("\n", offset);
        line = [];
        lines.push(line);
        continue;
      }
      const end = newline < 0 ? endOffset : Math.min(endOffset, newline);
      const text = code.slice(offset, end);
      const previous = line.at(-1);
      if (previous?.style === style) previous.text += text;
      else line.push({ text, style });
      offset = end;
    }
  };

  let spanAt = from;
  let spanClass = "";
  const flush = (end: number) => {
    if (end > spanAt && spanClass) {
      write(spanAt, null);
      write(end, spanClass as HighlightStyle);
    }
  };
  const startSpan = (pos: number, cls: string) => {
    if (cls !== spanClass) {
      flush(pos);
      if (pos > spanAt) spanAt = pos;
      spanClass = cls;
    }
  };

  walkHighlightRange(tree.cursor(IterMode.IncludeAnonymous), from, to, "", "", startSpan);
  flush(to);
  write(to, null);
  for (const row of lines) {
    if (!row.length) row.push({ text: "", style: null });
  }
  return lines;
}

function recordNodeContexts(
  tree: Tree,
  offset: number,
  path: string,
  out: WeakMap<Tree | TreeBuffer, string>,
) {
  for (let i = 0; i < tree.children.length; i++) {
    const child = tree.children[i];
    const pos = offset + (tree.positions[i] ?? 0);
    if (!child) continue;
    const key = `${pos}:${path}`;
    if (out.get(child) === key) continue;
    out.set(child, key);
    if (child instanceof Tree) {
      const nextPath = child.type.isAnonymous ? path : `${path}/${child.type.id}`;
      recordNodeContexts(child, pos, nextPath, out);
    }
  }
}

/** End offset of the leading prefix of `next` whose subtrees were reused verbatim under identical ancestor tags. */
function reusedPrefixEnd(
  next: Tree,
  previousContexts: WeakMap<Tree | TreeBuffer, string>,
  offset: number,
  path: string,
): number {
  let end = offset;
  for (let i = 0; i < next.children.length; i++) {
    const child = next.children[i];
    const pos = offset + (next.positions[i] ?? 0);
    if (!child) continue;
    if (previousContexts.get(child) === `${pos}:${path}`) {
      end = pos + child.length;
      continue;
    }
    if (child instanceof Tree) {
      const nextPath = child.type.isAnonymous ? path : `${path}/${child.type.id}`;
      const childEnd = reusedPrefixEnd(child, previousContexts, pos, nextPath);
      if (childEnd < pos + child.length) return childEnd;
      end = childEnd;
      continue;
    }
    return end;
  }
  return end;
}

export function highlightCode(code: string, filename: string): HighlightToken[][] {
  const parser = getLanguageForFile(filename)?.parser;
  if (!parser) return code.split("\n").map((text) => [{ text, style: null }]);
  return highlightSlice(code, parser.parse(code), 0, code.length);
}

/**
 * Incremental syntax highlighter for a growing fenced code block. Reuses the previous Lezer parse
 * tree and highlighted prefix lines on appends so streaming long blocks stays near O(1) per chunk
 * instead of O(N^2), then drops parse-tree state on `reset()`.
 */
export function createStreamingHighlighter() {
  let parser: Parser | null = null;
  let previousCode = "";
  let previousTree: Tree | null = null;
  let fragments: readonly TreeFragment[] = [];
  let contexts = new WeakMap<Tree | TreeBuffer, string>();
  let lines: HighlightToken[][] = [];
  let lineStarts: number[] = [0];

  function reset() {
    parser = null;
    previousCode = "";
    previousTree = null;
    fragments = [];
    contexts = new WeakMap();
    lines = [];
    lineStarts = [0];
  }

  function highlight(code: string, filename: string): HighlightToken[][] {
    const baseParser = getLanguageForFile(filename)?.parser ?? null;
    if (!baseParser) {
      reset();
      return code.split("\n").map((text) => [{ text, style: null }]);
    }
    const activeParser = streamingParserOf(baseParser);
    const appending =
      parser === activeParser &&
      previousTree !== null &&
      code.length >= previousCode.length &&
      code.startsWith(previousCode);

    if (appending && code.length === previousCode.length) return lines;

    const prevLen = previousCode.length;
    const nextFragments = appending
      ? TreeFragment.applyChanges(fragments, [
          { fromA: prevLen, toA: prevLen, fromB: prevLen, toB: code.length },
        ])
      : undefined;
    const nextTree = activeParser.parse(code, nextFragments);

    let startLine = 0;
    let startOffset = 0;
    const rootPath = String(nextTree.type.id);
    if (appending && previousTree && previousTree.type === nextTree.type) {
      const diffAt = reusedPrefixEnd(nextTree, contexts, 0, rootPath);
      const bound = Math.min(diffAt, prevLen);
      startLine = lineStarts.length - 1;
      while (startLine > 0 && (lineStarts[startLine] ?? 0) > bound) startLine--;
      startOffset = lineStarts[startLine] ?? 0;
    } else {
      contexts = new WeakMap();
      lines = [];
      lineStarts = [0];
    }
    recordNodeContexts(nextTree, 0, rootPath, contexts);

    const tailLines = highlightSlice(code, nextTree, startOffset, code.length);
    lines = startLine > 0 ? lines.slice(0, startLine).concat(tailLines) : tailLines;
    lineStarts.length = startLine + 1;
    let nl = code.indexOf("\n", startOffset);
    while (nl !== -1) {
      lineStarts.push(nl + 1);
      nl = code.indexOf("\n", nl + 1);
    }

    parser = activeParser;
    previousCode = code;
    previousTree = nextTree;
    fragments = TreeFragment.addTree(nextTree, nextFragments);
    return lines;
  }

  return { highlight, reset };
}
