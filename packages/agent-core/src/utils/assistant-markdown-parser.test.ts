import { assistantMarkdown } from "@stoa/agent-core/conversation-clipboard";
import { expect, it } from "vitest";

it.each([
  { markdown: "**open", displayed: "**open" },
  { markdown: "[open", displayed: "[open" },
  { markdown: "(c) (C) (r) (tm) (p)", displayed: "(c) (C) (r) (tm) (p)" },
  { markdown: "wait...", displayed: "wait..." },
  { markdown: "left -- right", displayed: "left -- right" },
  { markdown: 'command --dir="some name"', displayed: "command --dir=&quot;some name&quot;" },
  { markdown: "don't change my quote", displayed: "don't change my quote" },
])("keeps literal text from the assistant ($markdown)", ({ markdown, displayed }) => {
  expect(assistantMarkdown().renderInline(markdown)).toBe(displayed);
});

it("allows a file link without accepting executable link schemes", () => {
  const render = assistantMarkdown();
  expect(render.render("[open file](file:///tmp/notes.md)")).toContain(
    'href="file:///tmp/notes.md"',
  );
  expect(render.render("[bad](javascript:alert(1))")).not.toContain("href=");
});
