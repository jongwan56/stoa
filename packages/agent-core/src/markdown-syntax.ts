import MarkdownIt from "markdown-it-renderer";

const literalText = { html: false, typographer: false } as const;

export function createMarkdownParser({ linkify }: { linkify: boolean }) {
  return new MarkdownIt({ ...literalText, linkify }).use(htmlBreaks);
}

/**
 * The one HTML Stoa's Markdown reads: `<br>` as a line break. `normalizeMarkdownHtml` leaves it in
 * table rows, where Markdown has no line break of its own, and selection copy writes a cell's line
 * break that way. Escapes and code spans are read before it, so they stay literal.
 */
export function htmlBreaks(md: InstanceType<typeof MarkdownIt>) {
  md.inline.ruler.before("autolink", "html_break", (state, silent) => {
    if (!state.src.startsWith("<br>", state.pos)) return false;
    if (!silent) state.push("hardbreak", "br", 0);
    state.pos += "<br>".length;
    return true;
  });
}
