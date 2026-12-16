import cjkFriendly from "markdown-it-cjk-friendly";
import MarkdownIt, { type Delimiter, type StateInline, type Token } from "markdown-it-renderer";
import invariant from "tiny-invariant";
import { isAbsolutePath } from "./local-file-path";
import { htmlBreaks } from "./markdown-syntax";

/** The Markdown elements the parser produces, which the Agent Pane's renderer draws. */
export type NodeType =
  | "Document"
  | "Paragraph"
  | "Text"
  | "Link"
  | "Heading"
  | "LineBreak"
  | "SoftBreak"
  | "Strong"
  | "Emphasis"
  | "Strikethrough"
  | "Code"
  | "Image"
  | "Visualization"
  | "Blockquote"
  | "Admonition"
  | "UnorderedList"
  | "OrderedList"
  | "ListItem"
  | "CodeBlock"
  | "ThematicBreak"
  | "Table"
  | "TableHead"
  | "TableBody"
  | "TableRow"
  | "TableHeaderCell"
  | "TableCell";

export interface NodeAttributes {
  start?: string;
  level?: string;
  url?: string;
  /** Set on links the renderer made from text its link recognition matched. */
  recognizedLink?: string;
  title?: string;
  language?: string;
  fenceChar?: string;
  isTask?: string;
  taskChecked?: string;
  /** Set on images that share their paragraph with other content. */
  isInline?: boolean;
  colCount?: string;
  headRowCount?: string;
  bodyRowCount?: string;
  admonitionType?: string;
  align?: "left" | "center" | "right" | "default";
}

export interface ASTNode {
  type: NodeType;
  content?: string;
  attributes?: NodeAttributes;
  children?: ASTNode[];
}

/** The parser's options: soft line breaks as hard ones, and GitHub alerts in quotes. */
export interface MarkdownParseOptions {
  hardSoftBreaks?: boolean;
  admonitions?: boolean;
  inlineVisualizations?: boolean;
}

// A distinct marker keeps single tildes from pairing with double tildes.
const SINGLE_TILDE = 0x1007e;
// The npm alias isolates v15 from the Host's v10. The plugin supports v15, but its
// declaration resolves the legacy peer's @types/markdown-it through that alias.
const configureCjk = cjkFriendly as unknown as (md: InstanceType<typeof MarkdownIt>) => void;
const parser = new MarkdownIt({ html: false, linkify: true, typographer: false })
  .use(configureCjk)
  .use(htmlBreaks);
// the Host resolves file links itself and preserves their authored spelling.
const validateLink = parser.validateLink.bind(parser);
parser.validateLink = (url) => /^file:/i.test(url) || validateLink(url);
parser.normalizeLink = (url) => url;
parser.normalizeLinkText = (url) => url;
// Match GFM's www autolinks without turning bare filenames such as README.md
// into web URLs before the Pane's file recognizer can handle them.
parser.linkify.set({ fuzzyLink: true });
type LinkMatch = NonNullable<ReturnType<typeof parser.linkify.matchAtStart>>;

const isAsciiAlnum = (ch: string | undefined) => !!ch && /^[A-Za-z0-9]$/.test(ch);
const isDigit = (ch: string | undefined) => !!ch && /^[0-9]$/.test(ch);
const isSpace = (ch: string | undefined) => !!ch && /^\s$/u.test(ch);

/** MD4C's hostname segment from `off`: its end and component count, or null on brackets. */
function scanHost(source: string, start: number) {
  let off = start;
  let components = 0;
  let openBrackets = 0;
  let componentStart = start;
  let afterWordDelimiter = true;
  let afterComponentDelimiter = true;
  while (off < source.length) {
    const ch = source[off];
    if (ch === "(") openBrackets++;
    else if (ch === ")") {
      if (openBrackets <= 0) break;
      openBrackets--;
    }
    if (isAsciiAlnum(ch)) {
      afterWordDelimiter = false;
      afterComponentDelimiter = false;
    } else {
      if (afterWordDelimiter) break;
      if (ch === "-" || ch === "_") afterWordDelimiter = true;
      else if (ch === ".") {
        if (afterComponentDelimiter) break;
        afterComponentDelimiter = true;
        componentStart = off;
        components++;
      } else break;
    }
    off++;
  }
  if (off !== componentStart && (afterWordDelimiter || afterComponentDelimiter)) off--;
  if (off !== componentStart) components++;
  return openBrackets === 0 ? { end: off, components } : null;
}

/** Where MD4C's permissive autolink starting at `start` ends, as the Host's patched parser scans it,
 * or null where MD4C refuses it and leaves the URL to the Host's text-link pattern. */
function permissiveAutolinkEnd(source: string, start: number, host: number, minComponents: number) {
  const scanned = scanHost(source, host);
  if (!scanned || scanned.components < minComponents) return null;
  let end = scanned.end;
  if (source[end] === ":" && isDigit(source[end + 1])) {
    end += 2;
    while (isDigit(source[end])) end++;
  }
  // A colon that continues the URL is user info, which MD4C does not link.
  if (source[end] === ":" && end + 1 < source.length && !isSpace(source[end + 1])) return null;
  if (end < source.length && "/?#".includes(source[end] ?? "")) {
    const tail = end;
    let open = 0;
    let close = 0;
    for (; end < source.length; end++) {
      const ch = source[end] ?? "";
      const code = ch.charCodeAt(0);
      if (isSpace(ch) || ch === "<" || code < 0x20 || code === 0x7f) break;
      if (ch === "(") open++;
      else if (ch === ")") close++;
    }
    while (end > tail) {
      const ch = source[end - 1] ?? "";
      if (ch === ")" && close > open) close--;
      else if (!"?!.,:;*_~'\"".includes(ch)) break;
      end--;
    }
  }
  while (end > start && ".,;:!?".includes(source[end - 1] ?? "")) end--;
  const next = source[end];
  if (end < source.length && !isSpace(next) && !")}].!?,;:*_~'\"<".includes(next ?? ""))
    return null;
  return end;
}

/** Narrows a linkify match to MD4C's autolink, which only knows http, https, ftp and www. */
function asAutolink(source: string, match: LinkMatch): LinkMatch | null {
  if (match.schema === "mailto:") return match;
  const scheme = /^(?:https?|ftp):\/\//i.exec(source.slice(match.index));
  const www = !match.schema && /^www\./i.test(source.slice(match.index));
  if (!scheme && !www) return null;
  const end = scheme
    ? permissiveAutolinkEnd(source, match.index, match.index + scheme[0].length, 1)
    : permissiveAutolinkEnd(source, match.index, match.index + 4, 2);
  if (end === null) return null;
  const raw = source.slice(match.index, end);
  return { ...match, lastIndex: end, raw, text: raw, url: scheme ? raw : `http://${raw}` };
}
// markdown-it tests the whole inline block before its text tokens. Skip the domain
// scan when none of our autolinks can occur. Let it handle escapes and entities.
const testLinks = parser.linkify.test.bind(parser.linkify);
parser.linkify.test = (source) => /[:@&\\]|www\./i.test(source) && testLinks(source);
const matchLinks = parser.linkify.match.bind(parser.linkify);
parser.linkify.match = (source) =>
  (matchLinks(source) ?? []).flatMap((match) => asAutolink(source, match) ?? []);
const matchLinkAtStart = parser.linkify.matchAtStart.bind(parser.linkify);
parser.linkify.matchAtStart = (source) => {
  const match = matchLinkAtStart(source);
  return match && asAutolink(source, match);
};
parser.block.ruler.before(
  "paragraph",
  "inline_visualization",
  (state, start, _end, silent) => {
    if (!state.env.inlineVisualizations || state.level !== 0) return false;
    const line = state.src.slice(state.bMarks[start], state.eMarks[start]).trimEnd();
    const reference = /^\uE200visualize\uE202(.+)\uE201$/u.exec(line);
    if (!reference) return false;
    if (!silent) {
      let path: string | undefined;
      try {
        const payload = JSON.parse(reference[1] ?? "") as { path?: unknown } | null;
        const value = payload?.path;
        if (typeof value === "string" && isAbsolutePath(value) && /\.html$/i.test(value))
          path = value;
      } catch {
        // The renderer shows that a complete reference with an invalid payload is unavailable.
      }
      const token = state.push("inline_visualization", "", 0);
      token.content = path ?? "";
      token.map = [start, start + 1];
      state.line = start + 1;
    }
    return true;
  },
  { alt: ["paragraph"] },
);
parser.core.ruler.before("inline", "source_features", (state) => {
  state.tokens.forEach((token, index) => {
    const inline = state.tokens[index + 2];
    if (state.tokens[index + 1]?.type !== "paragraph_open" || inline?.type !== "inline") return;
    const task =
      token.type === "list_item_open" ? /^\[([ xX])\](?:[ \t]+|$)/.exec(inline.content) : null;
    if (task) {
      token.meta = { taskChecked: task[1] !== " " };
      inline.content = inline.content.slice(task[0].length);
    }
    const alert =
      token.type === "blockquote_open" && state.env.admonitions !== false
        ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\n|$)/.exec(inline.content)
        : null;
    if (alert) {
      token.meta = { admonitionType: alert[1]?.toLowerCase() };
      inline.content = inline.content.slice(alert[0].length);
    }
  });
});
const rangesByState = new WeakMap<StateInline, Set<number>>();
parser.inline.ruler.before("strikethrough", "single_tilde", (state, silent) => {
  if (silent || state.src[state.pos] !== "~") return false;
  const scan = state.scanDelims(state.pos, true);
  if (scan.length !== 1 || state.src[state.pos - 1] === "~") return false;
  let ranges = rangesByState.get(state);
  if (!ranges) {
    ranges = new Set();
    // Detect range separators without rewriting source. This rule only runs in
    // prose: escapes, code and link destinations remain the parser's responsibility.
    const pattern =
      /\p{Decimal_Number}(?:%|‰|℃|°[CF]?|원|명|개|회|년|월|일|시간|분|초|kg|km|cm|mm|GB|MB)?[ \t]*~(?=[ \t]*[+\-−]?\p{Decimal_Number})/gu;
    for (const match of state.src.matchAll(pattern)) ranges.add(match.index + match[0].length - 1);
    rangesByState.set(state, ranges);
  }
  if (ranges.has(state.pos)) return false;
  const token = state.push("text", "", 0);
  token.content = "~";
  // Retain the old parser's conservative single-tilde opening boundary. This
  // preserves prose such as 월~금, 서울~부산 and 좋아~정말~좋아.
  const previous = Array.from(state.src.slice(Math.max(0, state.pos - 2), state.pos)).at(-1) ?? "";
  state.delimiters.push({
    marker: SINGLE_TILDE,
    length: 0,
    token: state.tokens.length - 1,
    end: -1,
    open: scan.can_open && !/[\p{L}\p{N}]/u.test(previous),
    close: scan.can_close,
  });
  state.pos++;
  return true;
});
parser.inline.ruler2.before("strikethrough", "single_tilde", (state) => {
  function resolve(delimiters: Delimiter[]) {
    for (const opener of delimiters) {
      if (opener.marker !== SINGLE_TILDE || opener.end < 0) continue;
      const closer = delimiters[opener.end];
      invariant(closer, "Missing strikethrough closer");
      for (const [index, nesting] of [
        [opener.token, 1],
        [closer.token, -1],
      ] as const) {
        const token = state.tokens[index];
        invariant(token, "Missing strikethrough token");
        token.type = nesting === 1 ? "s_open" : "s_close";
        token.tag = "s";
        token.nesting = nesting;
        token.markup = "~";
        token.content = "";
      }
    }
  }
  resolve(state.delimiters);
  for (const meta of state.tokens_meta) if (meta?.delimiters) resolve(meta.delimiters);
});

const text = (content: string): ASTNode => ({ type: "Text", content });
const containers: Record<string, ASTNode["type"]> = {
  paragraph: "Paragraph",
  heading: "Heading",
  strong: "Strong",
  em: "Emphasis",
  s: "Strikethrough",
  link: "Link",
  blockquote: "Blockquote",
  bullet_list: "UnorderedList",
  ordered_list: "OrderedList",
  list_item: "ListItem",
  table: "Table",
  thead: "TableHead",
  tbody: "TableBody",
  tr: "TableRow",
  th: "TableHeaderCell",
  td: "TableCell",
};

/** Parses Markdown into the tree the Agent Pane's renderer draws, as the Host's MD4C parser shaped
 * it: soft line breaks become hard ones with `hardSoftBreaks`, and quotes opening with a GitHub
 * alert become admonitions unless `admonitions` is false. */
export function parseMarkdown(source: string, flags: MarkdownParseOptions = {}): ASTNode {
  return parseDocument(source, flags);
}

type Boundary = { offset: number; blocks: number };

type OpenFenceInfo = {
  bodyStart: number;
  fenceChar: string;
  fenceLen: number;
  attributes: NodeAttributes;
};

type OpenFenceState = OpenFenceInfo & {
  leading: ASTNode[];
};

function lineClosesFence(
  source: string,
  start: number,
  end: number,
  fenceChar: string,
  fenceLen: number,
): boolean {
  let pos = start;
  let spaces = 0;
  while (pos < end && source[pos] === " " && spaces < 3) {
    pos++;
    spaces++;
  }
  let count = 0;
  while (pos < end && source[pos] === fenceChar) {
    pos++;
    count++;
  }
  if (count < fenceLen) return false;
  while (pos < end) {
    const ch = source[pos];
    if (ch !== " " && ch !== "\t") return false;
    pos++;
  }
  return true;
}

function hasClosingFence(
  source: string,
  from: number,
  fenceChar: string,
  fenceLen: number,
): boolean {
  let lineStart = from;
  while (lineStart < source.length) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? source.length : nl;
    if (lineClosesFence(source, lineStart, lineEnd, fenceChar, fenceLen)) return true;
    // markdown-it drops a trailing whitespace-only partial line at EOF; let the full parser handle it.
    if (nl === -1) {
      let allBlank = true;
      for (let i = lineStart; i < lineEnd; i++) {
        const ch = source[i];
        if (ch !== " " && ch !== "\t") {
          allBlank = false;
          break;
        }
      }
      if (allBlank) return true;
      break;
    }
    lineStart = nl + 1;
  }
  return false;
}

/** Retain completed top-level blocks between appends. A reference definition can affect any
 * earlier block, and CR normalization changes line offsets; those documents use the full parser. */
export function streamingMarkdown(
  flags: MarkdownParseOptions,
  decorate: (tree: ASTNode) => ASTNode,
) {
  let prefix: ASTNode[] = [];
  let offset = 0;
  let previous = "";
  let openFence: OpenFenceState | null = null;
  return (source: string, streaming: boolean): ASTNode => {
    const incremental = streaming && !source.includes("]:") && !source.includes("\r");
    if (!incremental || !source.startsWith(previous)) {
      prefix = [];
      offset = 0;
      openFence = null;
    } else if (openFence) {
      const lastNewline = previous.lastIndexOf("\n");
      const scanFrom = Math.max(openFence.bodyStart, lastNewline + 1);
      if (!hasClosingFence(source, scanFrom, openFence.fenceChar, openFence.fenceLen)) {
        previous = source;
        const body = source.slice(openFence.bodyStart);
        const decorated = decorate({
          type: "Document",
          children: [
            {
              type: "CodeBlock",
              attributes: openFence.attributes,
              children: [text(body)],
            },
          ],
        });
        const tailChildren = decorated.children ?? [];
        return openFence.leading.length
          ? { ...decorated, children: openFence.leading.concat(tailChildren) }
          : decorated;
      }
      openFence = null;
    }
    previous = incremental ? source : "";
    let next: Boundary | undefined;
    let detectedFence: OpenFenceInfo | undefined;
    const tail = decorate(
      parseDocument(
        source.slice(offset),
        flags,
        incremental
          ? (at) => {
              next = at;
            }
          : undefined,
        incremental
          ? (fence) => {
              detectedFence = fence;
            }
          : undefined,
      ),
    );
    const children = tail.children ?? [];
    const result = prefix.length ? { ...tail, children: prefix.concat(children) } : tail;
    if (detectedFence && result.children?.at(-1)?.type === "CodeBlock") {
      openFence = {
        ...detectedFence,
        bodyStart: offset + detectedFence.bodyStart,
        leading: result.children.slice(0, -1),
      };
    }
    if (next) {
      prefix = prefix.concat(children.slice(0, next.blocks));
      offset += next.offset;
    }
    return result;
  };
}

function parseDocument(
  source: string,
  flags: MarkdownParseOptions,
  checkpoint?: (at: Boundary) => void,
  onOpenFence?: (fence: OpenFenceInfo) => void,
): ASTNode {
  function convert(tokens: Token[]): ASTNode[] {
    const root: ASTNode[] = [];
    const stack = [root];
    for (const token of tokens) {
      if (token.nesting === -1) {
        stack.pop();
        continue;
      }
      const parent = stack.at(-1);
      invariant(parent, "Unbalanced Markdown containers");
      if (token.type === "inline") {
        parent.push(...convert(token.children ?? []));
        continue;
      }
      let node: ASTNode;
      if (token.nesting === 1) {
        const type = token.meta?.admonitionType
          ? "Admonition"
          : containers[token.type.replace(/_open$/, "")];
        if (!type) throw new Error(`Unsupported Markdown container: ${token.type}`);
        const attributes: NodeAttributes = {};
        if (type === "Admonition") attributes.admonitionType = String(token.meta?.admonitionType);
        if (type === "Heading") attributes.level = token.tag.slice(1);
        if (type === "OrderedList") attributes.start = String(token.attrGet("start") ?? 1);
        if (type === "ListItem" && typeof token.meta?.taskChecked === "boolean") {
          attributes.isTask = "true";
          attributes.taskChecked = String(token.meta.taskChecked);
        }
        if (type === "Link") {
          // As MD4C emits links: an autolink is a plain link and an empty title is absent.
          attributes.url = String(token.attrGet("href") ?? "");
          const title = token.attrGet("title");
          if (title) attributes.title = String(title);
        }
        if (type === "TableCell" || type === "TableHeaderCell")
          attributes.align =
            (/text-align:(left|center|right)/.exec(
              String(token.attrGet("style") ?? ""),
            )?.[1] as NodeAttributes["align"]) ?? "default";
        const children: ASTNode[] = [];
        node = { type, attributes, children };
        stack.push(children);
      } else {
        switch (token.type) {
          case "text":
          case "text_special":
            node = text(token.content);
            break;
          case "code_inline":
            node = { type: "Code", children: [text(token.content)] };
            break;
          case "softbreak":
            node = { type: flags.hardSoftBreaks ? "LineBreak" : "SoftBreak" };
            break;
          case "hardbreak":
            node = { type: "LineBreak" };
            break;
          case "hr":
            node = { type: "ThematicBreak" };
            break;
          case "fence":
          case "code_block":
            node = {
              type: "CodeBlock",
              attributes: {
                language: parser.utils.unescapeAll(token.info.trim()).split(/\s+/)[0] ?? "",
                fenceChar: token.markup[0] ?? "",
              },
              children: [text(token.content)],
            };
            break;
          case "image":
            node = {
              type: "Image",
              attributes: {
                url: String(token.attrGet("src") ?? ""),
                title: String(token.attrGet("title") ?? ""),
              },
              children: token.children ? convert(token.children) : [text(token.content)],
            };
            break;
          case "inline_visualization":
            node = { type: "Visualization", content: token.content };
            break;
          default:
            throw new Error(`Unsupported Markdown token: ${token.type}`);
        }
      }
      parent.push(node);
    }
    return root;
  }
  const tokens = parser.parse(source, {
    admonitions: flags.admonitions,
    inlineVisualizations: flags.inlineVisualizations,
  });
  if (checkpoint || onOpenFence) {
    // A complete, unindented paragraph or heading after a blank line starts a fresh block
    // context. The parser's top-level map excludes lookalikes inside lists, quotes and fences.
    const starts = [0];
    for (let nl = source.indexOf("\n"); nl !== -1; nl = source.indexOf("\n", nl + 1))
      starts.push(nl + 1);
    if (checkpoint) {
      let blocks = 0;
      let last: Boundary | undefined;
      for (const token of tokens) {
        if (token.level !== 0 || token.nesting < 0) continue;
        const line = token.map?.[0];
        if (
          line !== undefined &&
          line + 1 < starts.length &&
          (token.type === "heading_open" || token.type === "paragraph_open")
        ) {
          const offset = starts[line] ?? 0;
          if (
            offset >= 2 &&
            source.slice(offset - 2, offset) === "\n\n" &&
            /[\p{L}\p{N}#]/u.test(source[offset] ?? "")
          )
            last = { offset, blocks };
        }
        blocks++;
      }
      if (last) checkpoint(last);
    }
    if (onOpenFence) {
      const lastToken = tokens.at(-1);
      const startLine = lastToken?.map?.[0];
      if (
        lastToken &&
        lastToken.type === "fence" &&
        lastToken.level === 0 &&
        startLine !== undefined
      ) {
        const openOffset = starts[startLine] ?? 0;
        const openLineEnd = source.indexOf("\n", openOffset);
        const fenceChar = lastToken.markup[0] ?? "";
        const fenceLen = lastToken.markup.length;
        if (
          openLineEnd !== -1 &&
          (fenceChar === "`" || fenceChar === "~") &&
          fenceLen >= 3 &&
          source.slice(openOffset, openOffset + fenceLen) === lastToken.markup
        ) {
          const bodyStart = openLineEnd + 1;
          const body = source.slice(bodyStart);
          if (lastToken.content === body) {
            onOpenFence({
              bodyStart,
              fenceChar,
              fenceLen,
              attributes: {
                language: parser.utils.unescapeAll(lastToken.info.trim()).split(/\s+/)[0] ?? "",
                fenceChar,
              },
            });
          }
        }
      }
    }
  }
  const tree: ASTNode = { type: "Document", children: convert(tokens) };
  function adapt(node: ASTNode) {
    const first = node.children?.[0];
    if (node.type === "Admonition" && first?.type === "Paragraph" && !first.children?.length)
      node.children?.shift();
    if (node.type === "Table") {
      const head = node.children?.find((child) => child.type === "TableHead");
      const body = node.children?.find((child) => child.type === "TableBody");
      node.attributes = {
        headRowCount: String(head?.children?.length ?? 0),
        bodyRowCount: String(body?.children?.length ?? 0),
        colCount: String(head?.children?.[0]?.children?.length ?? 0),
      };
    }
    node.children?.forEach(adapt);
  }
  adapt(tree);
  return tree;
}

/** Match a document-local fragment against rendered heading text, numbering duplicate slugs. */
export function headingIndex(titles: string[], fragment: string): number {
  let wanted: string;
  try {
    wanted = decodeURIComponent(fragment).toLowerCase();
  } catch {
    return -1;
  }
  const used = new Set<string>();
  return titles.findIndex((title) => {
    const base = title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
      .replace(/\s/g, "-");
    let slug = base;
    for (let n = 1; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    return slug === wanted;
  });
}

/** Source line for a link to a heading in a different Markdown file. */
export function headingLine(source: string, fragment: string): number | undefined {
  const tokens = parser.parse(source, {});
  const headings: { title: string; line: number }[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "heading_open" || !token.map) continue;
    const title = tokens[index + 1]?.children?.map((part) => part.content).join("") ?? "";
    headings.push({ title, line: token.map[0] + 1 });
  }
  return headings[
    headingIndex(
      headings.map((h) => h.title),
      fragment,
    )
  ]?.line;
}
