/**
 * What copying from the conversation puts on the clipboard: the Markdown or code as plain text,
 * and beside it the same rendered as HTML, so rich editors paste formatted text.
 */
import { createMarkdownParser } from "./markdown-syntax";

/** The two forms copied together. */
export type ClipboardText = { plainText: string; html: string };
type Format = "text/plain" | "text/html";

/** A clipboard that takes HTML, when the browser has one. */
export type HtmlClipboard = {
  canWriteHtml(): boolean;
  write(formats: Record<Format, Blob>): Promise<void>;
};

/** How to reach the clipboard: with HTML where the browser allows it, plain text always. */
export type ClipboardAccess = {
  html?: HtmlClipboard | null;
  writeText(text: string): Promise<unknown>;
};

/** HTML editors read the copy as UTF-8 only when it says so. */
const UTF8 = '<meta charset="utf-8">';

/**
 * A parser that renders assistant Markdown as the conversation does: bare addresses become links,
 * and `file://` links stand beside the ones Markdown already allows.
 */
export function assistantMarkdown() {
  const markdown = createMarkdownParser({ linkify: true });
  const allowed = markdown.validateLink.bind(markdown);
  markdown.validateLink = (link: string) => /^file:\/\//i.test(link.trimStart()) || allowed(link);
  return markdown;
}

let renderer: ReturnType<typeof assistantMarkdown> | undefined;

export function markdownClipboardText(markdown: string): ClipboardText {
  renderer ??= assistantMarkdown();
  return { plainText: markdown, html: UTF8 + renderer.render(markdown) };
}

const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => ENTITIES[char] ?? char);

/** Code as copied: inline as escaped text, a block as `pre` with its language's class. */
export function codeClipboardText(
  code: string,
  { language, block }: { language?: string | null; block: boolean },
): ClipboardText {
  const escaped = escapeHtml(code);
  if (!block) return { plainText: code, html: UTF8 + escaped };
  const name = language?.trim();
  const languageClass = name ? ` class="language-${escapeHtml(name)}"` : "";
  return { plainText: code, html: `${UTF8}<pre><code${languageClass}>${escaped}</code></pre>` };
}

/** Copies Markdown with its HTML where the clipboard takes both, and as plain text otherwise. */
export async function copyMarkdown(markdown: string, clipboard: ClipboardAccess): Promise<void> {
  const { html } = clipboard;
  if (html?.canWriteHtml()) {
    try {
      const copied = markdownClipboardText(markdown);
      const blob = (format: Format) =>
        new Blob([format === "text/html" ? copied.html : copied.plainText], { type: format });
      await html.write({ "text/plain": blob("text/plain"), "text/html": blob("text/html") });
      return;
    } catch {
      // A WebView may say it takes HTML and still refuse the write; plain text follows.
    }
  }
  await clipboard.writeText(markdown);
}
