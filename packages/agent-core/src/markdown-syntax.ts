import MarkdownIt from "markdown-it-renderer";

const literalText = { html: false, typographer: false } as const;

export function createMarkdownParser({ linkify }: { linkify: boolean }) {
  return new MarkdownIt({ ...literalText, linkify });
}
