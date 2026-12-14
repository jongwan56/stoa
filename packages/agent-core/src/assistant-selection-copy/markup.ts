/**
 * Attributes on the conversation's elements that tell selection copy which Markdown an element
 * stands for when its own tag does not say: a `div` drawn for a code block, a list's marker, a
 * table cell's alignment, an image's written address, or chrome to leave out.
 */
export const COPY_ATTR = {
  tag: "data-stoa-markdown-tag",
  ignore: "data-stoa-markdown-ignore",
  listMarker: "data-stoa-markdown-list-marker",
  listStart: "data-stoa-markdown-list-start",
  language: "data-stoa-markdown-language",
  align: "data-stoa-markdown-align",
  src: "data-stoa-markdown-src",
  alt: "data-stoa-markdown-alt",
  checked: "data-stoa-markdown-checked",
  imageSources: "data-stoa-markdown-image-sources",
} as const;

/**
 * Line breaks at the end of code, with any indent after the last one. Both ways of copying code
 * drop them, because pasting a final newline into a terminal runs the last line: a fence's body
 * always ends in one (several when blank lines precede the closing fence), and a selection gains
 * one whenever it runs past the end of a drawn line.
 */
export const CODE_TAIL_BREAKS = /(\r?\n[ \t]*)+$/;

/** The same marks as `dataset` entries, for elements drawn as inline code, a code block or chrome. */
export const copyMarks = {
  code: { stoaMarkdownTag: "code" },
  pre: { stoaMarkdownTag: "pre" },
  ignore: { stoaMarkdownIgnore: "true" },
} as const;

/** A code block's marks, naming the fence's language: the first word of its info string. */
export function codeBlockCopyMarks(info: string | null | undefined): Record<string, string> {
  const language = info?.trim().split(/\s+/)[0];
  return language ? { ...copyMarks.pre, stoaMarkdownLanguage: language } : { ...copyMarks.pre };
}

/** A task item's checkbox drawn without an `input`, which copies as one. */
export function taskCopyMarks(checked: boolean) {
  return { stoaMarkdownTag: "input", stoaMarkdownChecked: String(checked) } as const;
}

/** The addresses the Markdown wrote for its images, by the address each was drawn from. */
export function imageSourcesCopyMarks(written: Record<string, string>) {
  return { stoaMarkdownImageSources: JSON.stringify(written) };
}
