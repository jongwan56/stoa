import { normalizeMarkdownHtml } from "@stoa/agent-core/markdown-html";
import { type ASTNode, parseMarkdown } from "@stoa/agent-core/markdown-parser";
import { IMAGE_PLACEHOLDER, readAnswerSource } from "@stoa/agent-core/markdown-source";
import { describe, expect, it, test } from "vitest";

const adapted = (text: string, workspaceRoot?: string) =>
  readAnswerSource(text, { workspaceRoot }).markdown();

/** The block structure of `markdown` as the Pane parses it: types, with containers nested. */
function blocks(markdown: string): unknown[] {
  const shape = (node: ASTNode): unknown =>
    node.type === "Paragraph" || node.type === "Table"
      ? node.type
      : [node.type, ...(node.children ?? []).map(shape)];
  return (parseMarkdown(markdown, { hardSoftBreaks: true }).children ?? []).map(shape);
}

/** What prose link recognition turns into links in `text`. */
const proseLinks = (text: string, workspaceRoot?: string) =>
  Array.from(
    text.matchAll(readAnswerSource(text, { workspaceRoot }).recognition.text),
    (m) => m[0],
  );

describe("HTML an agent writes reads as the Markdown it stands for", () => {
  test.each([
    ["Run <b>all</b> and <strong>some</strong>", "Run **all** and **some**"],
    ["<i>quiet</i> or <em>loud</em>", "*quiet* or *loud*"],
    ["one<br>two<br/>three", "one  \ntwo  \nthree"],
    [
      "| a<br/>b | c |\n| - | - |\n| 1<BR>2 | 3 |\n\n> | q |\n> | - |\n> | x<br />y |",
      "| a<br>b | c |\n| - | - |\n| 1<br>2 | 3 |\n\n> | q |\n> | - |\n> | x<br>y |",
    ],
    [
      '| <p>one</p><p>two</p> | <ul><li>a</li><li>b</li></ul> |\n| - | - |\n| <code>a&#124;b</code> | <img alt="x&#124;y" src="https://e.test/i.png"> <b>ok</b> |\n| <details><summary>More</summary>Body.</details> | x<br> |',
      "| one<br>two | a<br>b |\n| - | - |\n| `a\\|b` | ![x\\|y](<https://e.test/i.png>) **ok** |\n| **More**<br>Body. | x |",
    ],
    ['<a href="https://docs.test/run">Run</a>s', "[Run](<https://docs.test/run>)s"],
    ['<a href="https://docs.test"><b>Bold</b></a>', "[**Bold**](<https://docs.test>)"],
    [
      '<img alt="Build [ok]" src="https://ci.test/b.png">',
      "![Build \\[ok\\]](<https://ci.test/b.png>)",
    ],
    ['<img alt="no source">', "no source"],
    ["Use <code>npm test</code> now", "Use `npm test` now"],
    ["<code>`tick`</code>", "`` `tick` ``"],
    ["<code>a &lt;b&gt; \\*c\\*</code>", "`a <b> \\*c\\*`"],
    ["keep<!-- hidden -->going", "keepgoing"],
    ["x<sup>2</sup> and H<sub>2</sub>O", "x2 and H2O"],
    ["<span>half</span><span>way</span>", "halfway"],
    ["<div><span>inside</span></div>", "inside"],
    ["<details><summary>Result</summary>Body.</details>", "**Result**\n\nBody."],
    ["<details><summary><h3>Title</h3></summary>x</details>", "**Title**\n\nx"],
    ["<details><summary><p>A</p><p>B</p></summary>x</details>", "**A B**\n\nx"],
    ["<p>first</p><p>second</p><h2>head</h2>", "first\n\nsecond\n\nhead"],
    ["<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>", "a b\n\nc d"],
  ])("%j", (html, markdown) => {
    expect(normalizeMarkdownHtml(html)).toBe(markdown);
  });

  test.each([
    "`<b>code</b>` stays",
    "```html\n<b>fenced</b>\n```",
    "~~~\n<a href='x'>y</a>\n~~~",
    "\\<b>escaped",
    "<https://auto.test> and <me@mail.test>",
  ])("leaves %j as written", (source) => {
    expect(normalizeMarkdownHtml(source)).toBe(source);
  });

  it("rewrites thousands of table rows without slowing down", () => {
    const row = "<tr><td>one</td><td>two</td></tr>";
    const lines = normalizeMarkdownHtml(`<table>${row.repeat(6_000)}</table>`).split("\n\n");
    expect(lines).toHaveLength(6_000);
    expect(new Set(lines)).toEqual(new Set(["one two"]));
  });
});

describe("text that would read as something else stays what was written", () => {
  it("keeps entities as their characters, outside code only", () => {
    expect(adapted("R&amp;D &#x2764; &#35;1 and `&amp;`")).toBe("R\\&D ❤ \\#1 and `&amp;`");
  });

  it("still separates an aligned single column after a literal ampersand", () => {
    expect(adapted("Intro & notes\nHeader\n:---\nrow")).toBe("Intro & notes\n\nHeader\n:---\nrow");
  });

  it("keeps a double pipe in prose from opening a spoiler", () => {
    expect(adapted("a || b and `c || d`")).toBe("a \\|\\| b and `c || d`");
  });

  it("keeps a table's empty cells empty", () => {
    expect(adapted("| a || c |\n| - | - | - |\n| 1 || 3 |")).toBe(
      "| a | | c |\n| - | - | - |\n| 1 | | 3 |",
    );
  });
});

describe("a table written right under a paragraph", () => {
  test.each([
    ["plain", "Intro\n| a |\n| - |\n| 1 |", "Intro\n\n| a |\n| - |\n| 1 |", ["Paragraph", "Table"]],
    [
      "in a quote",
      "> Intro\n> | a |\n> | - |\n> | 1 |",
      "> Intro\n>\n> | a |\n> | - |\n> | 1 |",
      [["Blockquote", "Paragraph", "Table"]],
    ],
    [
      "in a list item",
      "- Intro\n  | a |\n  | - |\n  | 1 |\n- Next",
      "- Intro\n\n  | a |\n  | - |\n  | 1 |\n- Next",
      [["UnorderedList", ["ListItem", "Paragraph", "Table"], ["ListItem", "Paragraph"]]],
    ],
    [
      "in a quote in a list item",
      "- > Intro\n  > | a |\n  > | - |\n  > | 1 |",
      "- > Intro\n  >\n  > | a |\n  > | - |\n  > | 1 |",
      [["UnorderedList", ["ListItem", ["Blockquote", "Paragraph", "Table"]]]],
    ],
    [
      "without outer pipes",
      "Intro\na | b\n:- | -:\n1 | 2",
      "Intro\n\na | b\n:- | -:\n1 | 2",
      ["Paragraph", "Table"],
    ],
    [
      "with CRLF",
      "Intro\r\n| a |\r\n| - |\r\n| 1 |",
      "Intro\r\n\r\n| a |\r\n| - |\r\n| 1 |",
      ["Paragraph", "Table"],
    ],
    [
      "with CR",
      "Intro\r| a |\r| - |\r| 1 |",
      "Intro\r\r| a |\r| - |\r| 1 |",
      ["Paragraph", "Table"],
    ],
    [
      "after a hard-break backslash",
      "Intro\\\n| a |\n| - |\n| 1 |",
      "Intro\\\n\n| a |\n| - |\n| 1 |",
      ["Paragraph", "Table"],
    ],
    [
      "after a fence",
      "```md\n| a |\n| - |\n```\nIntro\n| a |\n| - |\n| 1 |",
      "```md\n| a |\n| - |\n```\nIntro\n\n| a |\n| - |\n| 1 |",
      [["CodeBlock", ["Text"]], "Paragraph", "Table"],
    ],
  ])("still reads as a table %s", (_where, source, separated, shape) => {
    const markdown = adapted(source);
    expect(markdown).toBe(separated);
    expect(blocks(markdown)).toEqual(shape);
  });

  test.each([
    "| a |\n| - |\n| 1 |",
    "Intro\n\n| a |\n| - |\n| 1 |",
    "```md\nIntro\n| a |\n| - |\n```",
    "    Intro\n    | a |\n    | - |",
    "Intro\n| a | b |\n| - |\n| 1 |",
  ])("leaves %j alone", (source) => {
    expect(adapted(source)).toBe(source);
  });
});

describe("images", () => {
  it("lists the images to load, by the address written, references and quotes included", () => {
    const source = readAnswerSource(
      "> - ![Plot][p]\n\n![Web](https://img.test/a.png)\n\n```\n![Not](code.png)\n```\n\n[p]: plots/last.png\n[p]: plots/old.png",
    );
    expect(source.images.map(({ address, alt }) => [address, alt])).toEqual([
      ["plots/last.png", "Plot"],
      ["https://img.test/a.png", "Web"],
    ]);
  });

  it("shows each image as far as it has come", () => {
    const source = readAnswerSource(
      '![Local](figs/a.png "Fig. 1")\n\n![Web](https://img.test/b.png)\n\n![Gone](figs/c.png)',
    );
    // Before anything loaded: local images show their alt text, web images their address.
    expect(source.markdown().split("\n\n")).toEqual([
      "Local",
      "![Web](https://img.test/b.png)",
      "Gone",
    ]);
    const states = {
      urls: new Map([["figs/a.png", "blob:a"]]),
      pending: new Set(["https://img.test/b.png"]),
      unavailable: new Set(["figs/c.png"]),
    };
    expect(source.markdown(states).split("\n\n")).toEqual([
      '![Local](<blob:a> "Fig. 1")',
      `![Web](<${IMAGE_PLACEHOLDER}>)`,
      "Gone",
    ]);
  });

  it("keeps the punctuation of an alt text that stands in for its image", () => {
    const alt = String.raw`\*star\* \[x\]`;
    const source = readAnswerSource(`![${alt}](https://img.test/s.png)`);
    expect(source.markdown({ unavailable: new Set(["https://img.test/s.png"]) })).toBe(alt);
  });

  test.each([
    [
      ["Before", "![A](https://i.test/a.png)", "After"],
      ["Before", "", "![A](https://i.test/a.png)", "", "After"],
    ],
    [
      ["![A](https://i.test/a.png)", "![B](https://i.test/b.png)"],
      ["![A](https://i.test/a.png)", "", "![B](https://i.test/b.png)"],
    ],
    [
      ["Text\\", "[![A](https://i.test/a.png)](https://d.test)", "After"],
      ["Text", "", "[![A](https://i.test/a.png)](https://d.test)", "", "After"],
    ],
    [
      ["> Top", "> ![A](https://i.test/a.png)", "> End"],
      ["> Top", ">", "> ![A](https://i.test/a.png)", ">", "> End"],
    ],
    [
      ["- Top", "  ![A](https://i.test/a.png)", "  End"],
      ["- Top", "", "  ![A](https://i.test/a.png)", "", "  End"],
    ],
    [
      ["Icon ![A](https://i.test/a.png) inline", "After"],
      ["Icon ![A](https://i.test/a.png) inline", "After"],
    ],
  ])("an image on a line of its own becomes a block of its own: %j", (lines, expected) => {
    expect(adapted(lines.join("\n"))).toBe(expected.join("\n"));
  });
});

describe("links", () => {
  it("titles a link into the workspace with its path there, unless it has a title", () => {
    expect(adapted("[Open](/work/src/a.ts:3-4)", "/work")).toBe(
      '[Open](/work/src/a.ts:3-4 "src/a.ts:3-4")',
    );
    for (const title of ['""', "''", "()", '"Mine"'])
      expect(adapted(`[Open](/work/a.ts ${title})`, "/work")).toBe(`[Open](/work/a.ts ${title})`);
    expect(adapted("[Open](/elsewhere/a.ts)", "/work")).toBe("[Open](/elsewhere/a.ts)");
  });

  test.each([
    ["src/app.ts", "/work"],
    ["./scripts/run", "/work"],
    ["../up/x", "/work"],
    ["/abs/path", undefined],
    ["~/home/x", undefined],
    [String.raw`C:\Users\me`, undefined],
    ["lib/a.rs:12:3", "/work"],
    ["lib/run:7-9", "/work"],
    ["NOTES.md", "/work"],
    ["설명.md", undefined],
    ["https://site.test/path", undefined],
  ])("recognizes %s in prose", (token, root) => {
    expect(proseLinks(`See ${token} next.`, root)).toEqual([token]);
  });

  test.each(["3/4", "v1.2", "2024/10/16", "and/or", "packages/app", "example.com", "a.tsxmore"])(
    "leaves %s as words",
    (token) => {
      expect(proseLinks(`See ${token} next.`, "/work")).toEqual([]);
      expect(
        readAnswerSource(`\`${token}\``, { workspaceRoot: "/work" }).recognition.inlineCode.test(
          token,
        ),
      ).toBe(false);
    },
  );

  test.each([".", ",", ";", ":", "!", "?", ")", ").", "..."])(
    "ends a bare URL before a trailing %j",
    (mark) => {
      expect(proseLinks(`https://site.test/pull/7${mark} Done`)).toEqual([
        "https://site.test/pull/7",
      ]);
    },
  );

  test.each([
    "https://w.test/Function_(math)",
    "https://site.test/a?b=1&c=2",
    "https://site.test/a#L1",
  ])("keeps %s whole", (url) => {
    expect(proseLinks(`${url}.`)).toEqual([url]);
  });

  it("makes inline code a link when all of it is a local path, a URL or an offered command", () => {
    const source = readAnswerSource(
      "`src/[id].tsx`, `` src/odd`name.ts ``, `before/after`, `https://site.test`, `/review` and `run tests`",
      { workspaceRoot: "/work", commandNames: new Set(["review"]) },
    );
    const { inlineCode } = source.recognition;
    expect(
      ["src/[id].tsx", "src/odd`name.ts", "https://site.test", "/review"].map((code) =>
        inlineCode.test(code),
      ),
    ).toEqual([true, true, true, true]);
    expect(
      ["before/after", "run tests", "src/[id].ts"].map((code) => inlineCode.test(code)),
    ).toEqual([false, false, false]);
  });
});
