import { normalizeMarkdownHtml } from "@stoa/agent-core/markdown-html";
import { ASSISTANT_FILE_EXTENSIONS } from "@stoa/agent-core/source-file-types";
import type { Definition, Link, Nodes, Paragraph, PhrasingContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import { classifyAssistantFileLink } from "./path-links";

/**
 * An answer's Markdown as the Pane draws it. The text an agent wrote is adapted before parsing:
 * its HTML becomes Markdown, entities and `||` stay the characters written, a table written right
 * under a paragraph still reads as a table, an image on a line of its own becomes a block of its
 * own, and a link to a workspace file is titled with its workspace path. Images the Pane fetches
 * itself are swapped for their loaded address, a placeholder while they load, or their alt text
 * once they cannot be shown. Alongside come the patterns that turn paths, URLs and commands in
 * prose and inline code into links.
 */

/** An image the answer shows, where its Markdown sits in the adapted text. */
export interface AnswerImage {
  /** The address as written. */
  address: string;
  alt: string;
  title: string | null;
  from: number;
  to: number;
}

/** What turns plain text into links: matches in prose, and inline code matching whole. */
export interface LinkRecognition {
  text: RegExp;
  inlineCode: RegExp;
}

/** How far each image has come, by the address written. */
export interface ImageStates {
  /** The address each loaded image shows from. */
  urls?: ReadonlyMap<string, string>;
  /** Images that cannot be shown: their alt text or the supplied fallback stands in. */
  unavailable?: ReadonlySet<string>;
  unavailableText?: string;
  /** Images still loading: they hold their place with a blank image. */
  pending?: ReadonlySet<string>;
}

export interface AnswerSource {
  images: readonly AnswerImage[];
  recognition: LinkRecognition;
  /** The Markdown to parse, with each image as far as `states` says it has come. */
  markdown(states?: ImageStates): string;
}

/** Where a pressed link came from: an authored link, or text or inline code link recognition. */
export type LinkOrigin = "markdown" | "text" | "inline-code";

/** A transparent pixel an image shows while it loads, so the image keeps its box meanwhile. */
export const IMAGE_PLACEHOLDER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVQIHWP4DwABAQEAG7buVgAAAABJRU5ErkJggg==";

// --- Link recognition --------------------------------------------------------------------------

/** A path character (dots included) and one a path may end in (no dot). */
const PATH_ANY = "a-zA-Z0-9\\u0080-\\uFFFF_@.%+-";
const PATH_LAST = "a-zA-Z0-9\\u0080-\\uFFFF_@%+-";
const pathChar = `[${PATH_ANY}]`;
const segment = `${pathChar}*[${PATH_LAST}]`;
const slash = "[\\\\/]";
const moreSegments = `(?:${slash}${segment})`;
/** A file name with an extension the Pane knows, in either case. */
const knownFile = `${segment}\\.(?:${Array.from(ASSISTANT_FILE_EXTENSIONS, (suffix) =>
  suffix.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
).join("|")})`;
/** Somewhere ahead, before the path ends, there is a letter. */
const lettered = `(?=${pathChar}*(?:${slash}${pathChar}*)*[a-zA-Z])`;
const rooted = `(?:[A-Za-z]:[\\\\/]|\\.{0,2}\\/|~\\/)${lettered}${segment}${moreSegments}+`;
const nested = [
  `${segment}${moreSegments}*${slash}${knownFile}`,
  `${segment}${moreSegments}{2,}`,
  `${segment}${moreSegments}+(?=:)`,
];
const position = "(?::\\d+(?::\\d+)?(?:-\\d+(?::\\d+)?)?)?";
const pathInProse = [
  "(?<![a-zA-Z0-9\\u0080-\\uFFFF_@.%+~:/\\\\-])",
  `(?:${rooted}|${lettered}(?:${nested.join("|")})|${knownFile})`,
  position,
  `(?![a-zA-Z0-9\\u0080-\\uFFFF_@%+:/\\\\-]|\\.${pathChar})`,
].join("");

/** Quotes, ellipses and CJK punctuation, which end a bare URL. */
const PROSE_MARKS = [
  "\\u2018\\u2019\\u201C\\u201D\\u2026",
  "\\u3000-\\u3003\\u3008-\\u3011\\u3014-\\u301F",
  "\\uFF01-\\uFF0F\\uFF1A-\\uFF20\\uFF3B-\\uFF40\\uFF5B-\\uFF65",
].join("");
const urlChar = `[^\\s<>()"'\`${PROSE_MARKS}]`;
const parenthesized = `\\(${urlChar}*\\)`;
const urlEnd = `[^\\s<>()"'\`.,;:!?${PROSE_MARKS}]`;
const urlInProse = `https?://(?:${urlChar}|${parenthesized})*(?:${urlEnd}|${parenthesized})`;

const PROSE_LINKS = new RegExp(`${urlInProse}|${pathInProse}`, "g");

const DEFAULT_INLINE_CODE_LINKS = /^(?:https?:\/\/[^\s<>]+)$/;

/**
 * Inline code that is a link as a whole: a URL, or text written between backticks somewhere in
 * the answer that names a local path or an offered command. Every stretch between two backtick
 * runs of one length is a candidate, which covers every code span the parser can find.
 */
function inlineCodeLinks(markdown: string, root?: string, commands?: ReadonlySet<string>): RegExp {
  if (!markdown.includes("`")) return DEFAULT_INLINE_CODE_LINKS;
  const candidates = new Set<string>();
  const lastRun = new Map<number, number>();
  for (const run of markdown.matchAll(/`+/g)) {
    const length = run[0].length;
    const opened = lastRun.get(length);
    lastRun.set(length, run.index + length);
    if (opened === undefined) continue;
    let code = markdown.slice(opened, run.index).replace(/\r\n?|\n/g, " ");
    if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
    const local = classifyAssistantFileLink(code, { workspaceRoot: root });
    const command = code.startsWith("/") && commands?.has(code.slice(1));
    if ((local && local.kind !== "external") || command)
      candidates.add(code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
  if (candidates.size === 0) return DEFAULT_INLINE_CODE_LINKS;
  return new RegExp(`^(?:${["https?://[^\\s<>]+", ...candidates].join("|")})$`);
}

// --- Adaptation --------------------------------------------------------------------------------

type Edit = { from: number; to: number; text: string };

/** Text that reads as itself in Markdown: every ASCII punctuation mark escaped. */
function asLiteral(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

function spanOf(node: Nodes): { from: number; to: number } | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
}

/** Whether `node` shows only an image, linked or not. */
function onlyImage(node: PhrasingContent): boolean {
  if (node.type === "image" || node.type === "imageReference") return true;
  if (node.type !== "link" && node.type !== "linkReference") return false;
  const [inner, ...rest] = node.children;
  return inner !== undefined && rest.length === 0 && onlyImage(inner);
}

/** Visits `node` and its descendants in document order with the sibling before each. */
function visit(node: Nodes, see: (node: Nodes, before: Nodes | undefined) => void, before?: Nodes) {
  see(node, before);
  if (!("children" in node)) return;
  let previous: Nodes | undefined;
  for (const child of node.children) {
    visit(child, see, previous);
    previous = child;
  }
}

/** Applies edits that do not overlap in one pass; ones sharing a boundary keep their order. */
function applyEdits(source: string, edits: readonly Edit[]): string {
  const backwards = edits.toSorted((a, b) => b.from - a.from);
  const parts: string[] = [];
  let rest = source.length;
  for (const edit of backwards) {
    if (edit.to > rest) {
      // Overlapping edits apply one after another from the end.
      let text = source;
      for (const next of backwards)
        text = text.slice(0, next.from) + next.text + text.slice(next.to);
      return text;
    }
    parts.push(source.slice(edit.to, rest), edit.text);
    rest = edit.from;
  }
  parts.push(source.slice(0, rest));
  return parts.reverse().join("");
}

const ENTITY = /(?<!\\)&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g;
const SPOILER = /(?<!\\)\|\|/g;
const REMOTE = /^(?:https?|data|blob):/i;

/** Looks for a paragraph and header immediately before a possible GFM delimiter. */
function mayContainTable(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  let precedingLines = 0;
  for (const line of markdown.split(/\r\n?|\n/)) {
    if (
      precedingLines >= 2 &&
      line.includes("|") &&
      line.includes("-") &&
      /^[\t >|:-]+$/.test(line)
    )
      return true;
    precedingLines = /[^\t >]/.test(line) ? precedingLines + 1 : 0;
  }
  return false;
}

export interface AnswerSourceOptions {
  workspaceRoot?: string;
  /** The commands the agent offers, by name without the slash: in inline code they become links. */
  commandNames?: ReadonlySet<string>;
}

export function readAnswerSource(text: string, options: AnswerSourceOptions = {}): AnswerSource {
  const { workspaceRoot, commandNames } = options;
  const markdown = normalizeMarkdownHtml(text);
  const recognition = {
    text: PROSE_LINKS,
    inlineCode: inlineCodeLinks(markdown, workspaceRoot, commandNames),
  };
  // Most answers need no adaptation; reading them as a tree is the costly part.
  const adapts =
    markdown.includes("![") ||
    markdown.includes("||") ||
    // Skip literal ampersands (often && in code) only when neither an entity nor
    // a table is possible. GFM even accepts a single column with just :- or -:.
    (markdown.includes("&") && /&[a-zA-Z#]|\||:-|-:/.test(markdown)) ||
    mayContainTable(markdown) ||
    Boolean(workspaceRoot && markdown.includes("]("));
  if (!adapts) return { images: [], recognition, markdown: () => markdown };

  const tree = fromMarkdown(markdown, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });
  // The first definition of a label is the one references use.
  const definitions = new Map<string, Definition>();
  visit(tree, (node) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
  });

  const edits: Edit[] = [];
  const images: AnswerImage[] = [];
  const brokenLines = new Set<number>();
  const workspacePrefix = workspaceRoot ? `${workspaceRoot}/` : null;

  /** Puts an image that has a line of a paragraph to itself in a paragraph of its own. */
  function isolateImages(paragraph: Paragraph, whole: { from: number; to: number }) {
    for (const child of paragraph.children) {
      const image = spanOf(child);
      if (!image || !onlyImage(child)) continue;
      const lineStart = markdown.lastIndexOf("\n", image.from - 1) + 1;
      const newline = markdown.indexOf("\n", image.to);
      const lineEnd = newline < 0 ? markdown.length : newline;
      const before = markdown.slice(lineStart, image.from);
      if (image.from !== whole.from && /[^\s>]/.test(before)) continue;
      if (!/^\s*\\?$/.test(markdown.slice(image.to, lineEnd))) continue;
      const quote = before.replace(/[^>]/g, " ").trimEnd();
      const breaks = [
        lineStart > whole.from ? lineStart - 1 : null,
        lineEnd < whole.to ? lineEnd : null,
      ];
      for (const at of breaks) {
        if (at === null || brokenLines.has(at)) continue;
        brokenLines.add(at);
        // A hard break's backslash goes with the line break it marked.
        const from = markdown[at - 1] === "\\" ? at - 1 : at;
        edits.push({ from, to: at + 1, text: `\n${quote}\n` });
      }
    }
  }

  /** Titles a link into the workspace with its path there, unless it has a title already. */
  function titleWorkspaceLink(link: Link, span: { from: number; to: number }) {
    if (!workspacePrefix || link.title !== null || !link.url.startsWith(workspacePrefix)) return;
    if (/\s(?:""|''|\(\))\s*\)$/.test(markdown.slice(span.from, span.to))) return;
    const at = span.to - 1;
    const path = link.url.slice(workspacePrefix.length);
    edits.push({ from: at, to: at, text: ` ${JSON.stringify(path)}` });
  }

  visit(tree, (node, before) => {
    const span = spanOf(node);
    if (!span) return;
    switch (node.type) {
      case "paragraph":
        isolateImages(node, span);
        return;
      case "link":
        titleWorkspaceLink(node, span);
        return;
      case "table": {
        const tableLine = node.position?.start.line ?? 0;
        if (before?.type !== "paragraph" || before.position?.end.line !== tableLine - 1) return;
        // Leave a blank line, inside the same quotes, between the paragraph and the table.
        const lineStart =
          Math.max(
            markdown.lastIndexOf("\n", span.from - 1),
            markdown.lastIndexOf("\r", span.from - 1),
          ) + 1;
        const lineBreak = markdown.slice(lineStart - 2, lineStart).replace(/[^\r\n]/g, "");
        const quote = markdown.slice(lineStart, span.from).replace(/[^>]/g, " ").trimEnd();
        edits.push({
          from: lineStart - lineBreak.length,
          to: lineStart,
          text: lineBreak + quote + lineBreak,
        });
        return;
      }
      case "tableRow": {
        // An empty cell between two pipes keeps a space, so `||` is not read as a spoiler.
        for (const pipes of markdown.slice(span.from, span.to).matchAll(/(?<!\\)\|(?=\|)/g)) {
          const at = span.from + pipes.index + 1;
          edits.push({ from: at, to: at, text: " " });
        }
        return;
      }
      case "image":
      case "imageReference": {
        const target = node.type === "image" ? node : definitions.get(node.identifier);
        if (target)
          images.push({
            ...span,
            address: target.url,
            title: target.title ?? null,
            alt: node.alt ?? "",
          });
        return;
      }
      case "text": {
        const written = markdown.slice(span.from, span.to);
        const kept = written
          .replace(ENTITY, (entity) => asLiteral(decodeString(entity)))
          .replace(SPOILER, "\\|\\|");
        if (kept !== written) edits.push({ ...span, text: kept });
        return;
      }
    }
  });

  return {
    images,
    recognition,
    markdown({ urls, unavailable, unavailableText, pending }: ImageStates = {}) {
      const shown = [...edits];
      for (const image of images) {
        const { address } = image;
        const loading = pending?.has(address) ?? false;
        let text: string;
        if (unavailable?.has(address)) text = asLiteral(unavailableText ?? image.alt);
        else if (!loading && REMOTE.test(address)) continue;
        else {
          const url = loading ? IMAGE_PLACEHOLDER : urls?.get(address);
          if (!url) text = asLiteral(image.alt);
          else {
            const alt = image.alt.replace(/[[\]\\]/g, "\\$&");
            const title = image.title ? ` ${JSON.stringify(image.title)}` : "";
            text = `![${alt}](<${url}>${title})`;
          }
        }
        shown.push({ from: image.from, to: image.to, text });
      }
      return applyEdits(markdown, shown);
    },
  };
}
