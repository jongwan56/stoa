import { Parser } from "htmlparser2";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";

/**
 * Agents write some of an answer in HTML, as GitHub shows it: badges as linked images, `<details>`
 * summaries, `<br>`, bold and italic tags, table markup. The Pane draws Markdown only, so that HTML
 * is rewritten here as the Markdown it stands for before the answer is parsed. Tags written inside
 * Markdown code stay as they are.
 */

type Span = readonly [from: number, to: number];

/** Where each outermost node of the given kinds sits in `markdown`, in document order. */
function spansOf(markdown: string, kinds: ReadonlySet<string>, withoutHtml = false): Span[] {
  const tree = fromMarkdown(
    markdown,
    withoutHtml ? { extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }] } : undefined,
  );
  const spans: Span[] = [];
  const visit = (node: Nodes) => {
    if (!kinds.has(node.type)) {
      if ("children" in node) for (const child of node.children) visit(child);
      return;
    }
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from !== undefined && to !== undefined) spans.push([from, to]);
  };
  visit(tree);
  return spans;
}

const HTML_NODES = new Set(["html"]);
const CODE_NODES = new Set(["code", "inlineCode"]);

/** Tags that stand for a block of their own: their text is separated from what surrounds it. */
const BLOCK_TAGS = new Set(
  "article blockquote div h1 h2 h3 h4 h5 h6 li ol p pre section table tr ul".split(" "),
);
const STRESS = new Map([
  ["b", "**"],
  ["strong", "**"],
  ["i", "*"],
  ["em", "*"],
]);

const ENTITY = /&(?:#(?:[Xx][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g;
const ATTRIBUTE = String.raw`\s+[^\s"'=<>${"`"}]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>${"`"}]+))?`;
/** A comment, a closing tag or an opening tag, where the scan stands. */
const TAG = new RegExp(
  [
    String.raw`<!--[\s\S]*?-->`,
    String.raw`<\/[A-Za-z][\w-]*\s*>`,
    String.raw`<[A-Za-z][\w-]*(?:${ATTRIBUTE})*\s*\/?>`,
  ].join("|"),
  "y",
);
/** `<code>` and `<summary>` with their content, read whole: Markdown may split the pair. */
const PAIR = /<(code|summary)\b[^>]*>([\s\S]*?)<\/\1\s*>/iy;

/** Inline code holding `html`'s text exactly, its fence longer than any backtick run inside. */
function codeSpan(html: string): string {
  const text = html.replace(ENTITY, (entity) => decodeString(entity));
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** A summary's title in bold on a line of its own, its blocks joined by spaces. */
function summaryLine(html: string): string {
  const title = normalizeMarkdownHtml(html).trim();
  const blocks = fromMarkdown(title).children.flatMap((block) => {
    const from = block.position?.start.offset;
    const to = block.position?.end.offset;
    return from === undefined || to === undefined ? [] : [title.slice(from, to)];
  });
  return `**${blocks.join(" ")}**\n\n`;
}

function attributesOf(tag: string): Record<string, string> {
  let found: Record<string, string> = {};
  new Parser({ onopentag: (_, attributes) => (found = attributes) }).end(tag);
  return found;
}

/** A link destination in angle brackets cannot hold `<`, `>` or a line break. */
function destination(url: string): string {
  return `<${url.replace(/[<>\r\n]/g, encodeURIComponent)}>`;
}

/** Rewrites the HTML of `source` as Markdown, leaving tags inside Markdown code literal. */
export function normalizeMarkdownHtml(source: string): string {
  // A comparison such as "i < count" needs no HTML pass. Keep the scan
  // conservative: comments and both opening and closing tags can be rewritten.
  if (!source.includes("<") || !source.includes(">") || !/<[a-zA-Z/!]/.test(source)) return source;
  const html = spansOf(source, HTML_NODES);
  if (!html.length) return source;
  // With HTML switched off, a tag written between backticks reads as the code it is.
  const code = spansOf(source, CODE_NODES, true);

  const links: (string | undefined)[] = [];
  let afterBlock = true;
  let lastTagEnd = 0;

  /** What separates a block tag closing at `to` from what follows it. */
  function closingBreak(to: number): string {
    if (source.startsWith("\n\n", to)) return "";
    const next = /\s*\S/y;
    next.lastIndex = to;
    if (!next.exec(source)) return "";
    const closer = /<\/([\w-]+)/y;
    closer.lastIndex = next.lastIndex - 1;
    const name = closer.exec(source)?.[1]?.toLowerCase();
    return name && BLOCK_TAGS.has(name) ? "" : "\n\n";
  }

  function rewrite(tag: string, from: number, to: number): string {
    if (tag.startsWith("<!--")) return "";
    const closing = tag.startsWith("</");
    const name = /^<\/?([\w-]+)/.exec(tag)?.[1]?.toLowerCase() ?? "";
    const startsBlock = afterBlock && source.slice(lastTagEnd, from).trim() === "";
    afterBlock = BLOCK_TAGS.has(name);
    lastTagEnd = to;

    const stress = STRESS.get(name);
    if (stress) return stress;
    if (name === "a") {
      if (closing) {
        const url = links.pop();
        return url === undefined ? "" : `](${destination(url)})`;
      }
      const { href } = attributesOf(tag);
      links.push(href);
      return href === undefined ? "" : "[";
    }
    if (name === "img") {
      if (closing) return "";
      const { alt = "", src } = attributesOf(tag);
      return src ? `![${alt.replace(/[[\]\\]/g, "\\$&")}](${destination(src)})` : alt;
    }
    if (name === "br") return closing ? "" : "  \n";
    if (name === "summary") return closing ? "**\n\n" : "**";
    if (name === "details") {
      const atEdge = closing ? to === source.length : from === 0;
      return atEdge ? "" : "\n\n";
    }
    if (name === "td" || name === "th") {
      // Cells of a row read as words apart.
      return closing && /^<t[dh]\b/i.test(source.slice(to, to + 4)) ? " " : "";
    }
    if (!afterBlock) return "";
    if (!closing) return startsBlock ? "" : "\n\n";
    return closingBreak(to);
  }

  const out: string[] = [];
  let copied = 0;
  let nextCode = 0;
  const literal = (at: number) => {
    while (nextCode < code.length && (code[nextCode]?.[1] ?? 0) <= at) nextCode++;
    const span = code[nextCode];
    return source[at - 1] === "\\" || (span !== undefined && span[0] <= at);
  };

  for (const [from, to] of html) {
    let scan = Math.max(from, copied);
    for (;;) {
      const open = source.indexOf("<", scan);
      if (open < 0 || open >= to) break;
      scan = open + 1;
      if (literal(open)) continue;

      PAIR.lastIndex = open;
      const pair = PAIR.exec(source);
      if (pair) {
        // Read before the summary is rewritten: that rewrite runs this scan again.
        const past = PAIR.lastIndex;
        const inner = pair[2] ?? "";
        out.push(
          source.slice(copied, open),
          pair[1]?.toLowerCase() === "code" ? codeSpan(inner) : summaryLine(inner),
        );
        copied = scan = past;
        continue;
      }
      TAG.lastIndex = open;
      const tag = TAG.exec(source)?.[0];
      if (tag === undefined) continue;
      scan = TAG.lastIndex;
      out.push(source.slice(copied, open), rewrite(tag, open, scan));
      copied = scan;
    }
  }
  out.push(source.slice(copied));
  return out.join("");
}
