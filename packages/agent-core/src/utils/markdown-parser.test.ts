import { createMarkdownParser } from "@stoa/agent-core/markdown-syntax";
import { expect, test } from "vitest";

test("the transcript keeps provider punctuation even where typographic substitutions could occur", () => {
  const examples = [
    ...["c", "C", "r", "R", "tm", "TM"].map((symbol) => `(${symbol})`),
    "+-",
    "A.. B",
    "Wait...",
    "Who????",
    "Go!!!!",
    "Here,, yes",
    "x -- y",
    "abc--xyz",
    "x --- y",
    'npm run --name="two words"',
    "don't change it",
  ];
  const plain = createMarkdownParser({ linkify: true });
  const rich = createMarkdownParser({ linkify: true }).set({ typographer: true });
  for (const text of examples) {
    const original = plain.utils.escapeHtml(text);
    expect(plain.renderInline(text)).toBe(original);
    expect(rich.renderInline(text)).not.toBe(original);
  }
});

test.each(["file:///work/notes.md", "javascript:void(0)"])(
  "the transcript does not turn %s into a navigation link",
  (destination) => {
    expect(createMarkdownParser({ linkify: true }).render(`[notes](${destination})`)).not.toContain(
      "href=",
    );
  },
);

test.each([true, false])("bare HTTPS text only becomes a link when enabled (%s)", (linkify) => {
  const output = createMarkdownParser({ linkify }).render("Docs at https://example.net/guide");
  expect(output.includes('href="https://example.net/guide"')).toBe(linkify);
});
