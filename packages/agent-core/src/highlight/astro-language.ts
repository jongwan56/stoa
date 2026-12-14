import { htmlLanguage } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { LanguageSupport } from "@codemirror/language";
import { parseMixed } from "@lezer/common";

/** An Astro page starts with optional TypeScript frontmatter before its HTML. */
export function astro() {
  const typescript = javascript({ typescript: true }).language.parser;
  return new LanguageSupport(
    htmlLanguage.configure({
      wrap: parseMixed((node, input) => {
        if (!node.type.isTop) return null;
        const source = input.read(node.from, node.to);
        const opening = /^---[ \t]*\r?\n/.exec(source);
        if (!opening) return null;
        const start = opening[0].length;
        const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(source.slice(start));
        if (!closing) return null;
        return {
          parser: typescript,
          overlay: [{ from: node.from + start, to: node.from + start + closing.index }],
        };
      }),
    }),
  );
}
