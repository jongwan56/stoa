import { createAssistantSelectionClipboardContent } from "@stoa/agent-core/copy-conversation-selection";
import { afterEach, describe, expect, test } from "vitest";

function node(tag: string, attrs: Record<string, string>, ...children: (Node | string)[]) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  el.append(...children);
  return el;
}
const box = (...children: (Node | string)[]) => node("div", {}, ...children);
const span = (text: string) => node("span", {}, text);
const md = (tag: string, ...children: (Node | string)[]) =>
  node(
    ["code", "strong", "em", "s"].includes(tag) ? "span" : "div",
    { "data-stoa-markdown-tag": tag },
    ...children,
  );
const paragraph = (text: string) => md("p", span(text));
const mounted: HTMLElement[] = [];

function mount(el: HTMLElement) {
  document.body.append(el);
  mounted.push(el);
  return el;
}
function message(...blocks: HTMLElement[]) {
  return node("div", { "data-testid": "assistant-message" }, ...blocks);
}
function transcript(rows: { id: string; blocks: HTMLElement[] }[]) {
  const view = node("div", { "data-testid": "agent-chat-scroll" });
  for (const { id, blocks } of rows) {
    for (const [i, block] of blocks.entries())
      view.append(
        node(
          "div",
          { "data-history-row-id": `${id}:block:${i}`, "data-message-id": id },
          message(block),
        ),
      );
  }
  return mount(view);
}

type Boundary = readonly [Node, number];
function copy(range: Range) {
  const selection = window.getSelection();
  if (!selection) throw new Error("Selection unavailable");
  selection.removeAllRanges();
  selection.addRange(range);
  return createAssistantSelectionClipboardContent(selection);
}
function between([start, from]: Boundary, [end, to]: Boundary) {
  const range = document.createRange();
  range.setStart(start, from);
  range.setEnd(end, to);
  return copy(range);
}
function contentOf(el: Element) {
  const range = document.createRange();
  range.selectNodeContents(el);
  return copy(range);
}
function text(root: Node, token: string, occurrence = 0): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let count = 0;
  for (let step = walker.nextNode(); step; step = walker.nextNode()) {
    if (step.textContent === token && count++ === occurrence) return step as Text;
  }
  throw new Error(`Couldn't find the text token ${JSON.stringify(token)}`);
}
function across(root: Node, first: string, last: string, start = 0, end = last.length) {
  return between([text(root, first), start], [text(root, last), end]);
}
function plain(root: Node, first: string, last: string, start = 0, end = last.length) {
  return across(root, first, last, start, end)?.plainText ?? null;
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  for (const root of mounted.splice(0)) root.remove();
});

const smallCode = "const port = 8080;";
const fenced = (code: string, language = "ts") => [`\`\`\`${language}`, code, "```"].join("\n");
function codeBlock(parts: (Node | string)[], language: string | null = "ts") {
  const pre = md("pre", md("code", ...parts));
  if (language !== null) pre.dataset.stoaMarkdownLanguage = language;
  return pre;
}
function marker(value: string) {
  return node(
    "span",
    {
      "data-stoa-markdown-list-marker": "true",
      "data-stoa-markdown-ignore": "true",
    },
    value,
  );
}
function item(mark: string, ...body: HTMLElement[]) {
  return md("li", marker(mark), box(...body));
}
function list(start: number | null, ...items: HTMLElement[]) {
  const collection = md(start === null ? "ul" : "ol", ...items);
  if (start !== null) collection.dataset.stoaMarkdownListStart = String(start);
  return collection;
}
const one = "Watch a file";
const two = "Open a Pane";
function sample() {
  return mount(
    message(
      md("p", "Use ", md("strong", "native input"), " and ", md("code", "launch_pane"), "."),
      list(null, item("•", span(one)), item("•", span(two))),
      codeBlock([smallCode]),
    ),
  );
}

const original = "https://example.test/summary.png";
function graphic(...children: HTMLElement[]) {
  const image = md("img", ...children);
  image.dataset.stoaMarkdownSrc = original;
  image.dataset.stoaMarkdownAlt = "summary";
  return image;
}
function previewImage() {
  return node("img", { src: "blob:https://example.test/preview", alt: "" });
}
const markdownImage = `![summary](${original})`;

describe("boundaries of one Pane transcript", () => {
  test("defers to the browser for missing, collapsed or unrelated ranges", () => {
    expect(createAssistantSelectionClipboardContent(null)).toBeNull();
    const body = sample();
    expect(across(body, "native input", "native input", 2, 2)).toBeNull();
    const outside = mount(span("elsewhere"));
    expect(across(outside, "elsewhere", "elsewhere")).toBeNull();
  });

  test("copies the selected pieces of consecutive rendered blocks sharing a message id", () => {
    const view = transcript([
      { id: "reply", blocks: [paragraph("Read the source."), paragraph("Apply the edit.")] },
    ]);
    expect(plain(view, "Read the source.", "Apply the edit.", 9, 5)).toBe("source.\n\nApply");
  });

  test("does not join a selection crossing message ids", () => {
    const view = transcript([
      { id: "first", blocks: [paragraph("Read the source."), paragraph("Review the change.")] },
      { id: "second", blocks: [paragraph("Apply the edit.")] },
    ]);
    expect(across(view, "Review the change.", "Apply the edit.", 0, 5)).toBeNull();
  });

  test("two matching ids outside a transcript cannot be joined", () => {
    const view = transcript([
      { id: "reply", blocks: [paragraph("Read the source."), paragraph("Apply the edit.")] },
    ]);
    const detached = mount(box(...Array.from(view.children)));
    expect(across(detached, "Read the source.", "Apply the edit.")).toBeNull();
  });

  test("crossing two standalone assistant messages stays with normal browser copying", () => {
    const first = sample();
    const last = sample();
    expect(between([text(first, "native input"), 0], [text(last, "native input"), 4])).toBeNull();
  });

  test("the gap below a preview selects only the continuation", () => {
    const background = node("div", {
      style: "background-image:url(blob:https://example.test/preview)",
    });
    const view = transcript([
      {
        id: "reply",
        blocks: [
          paragraph("Summary before"),
          md("p", graphic(box(background, previewImage()))),
          paragraph("Continue with the file"),
        ],
      },
    ]);
    expect(between([background, 0], [text(view, "Continue with the file"), 8])?.plainText).toBe(
      "Continue",
    );
  });

  test("the failed preview's selected error text still identifies its original image", () => {
    const view = transcript([
      {
        id: "reply",
        blocks: [
          md("p", graphic(box("Unable to display image"))),
          paragraph("Continue with the file"),
        ],
      },
    ]);
    expect(plain(view, "Unable to display image", "Continue with the file", 7, 8)).toBe(
      `${markdownImage}\n\nContinue`,
    );
  });
});

describe("selection and the Markdown structure it crosses", () => {
  test("selecting the whole message keeps prose, list formatting and the complete code fence", () => {
    const clipboard = contentOf(sample());
    expect(clipboard?.plainText).toBe(
      ["Use **native input** and `launch_pane`.", `- ${one}\n- ${two}`, fenced(smallCode)].join(
        "\n\n",
      ),
    );
    expect(clipboard?.html).toContain(`<div>- ${one}</div>`);
    expect(clipboard?.html).toContain(`<div>- ${two}</div>`);
    expect(clipboard?.html).not.toMatch(/<(ul|li)>/);
  });

  test.each([
    ["native input", 1, 6, "ative", "strong"],
    ["launch_pane", 2, 8, "unch_p", "code"],
  ] as const)(
    "partial %s text never copies the surrounding markup",
    (token, from, to, expected, tag) => {
      const result = across(sample(), token, token, from, to);
      expect(result?.plainText).toBe(expected);
      expect(result?.html).not.toContain(`<${tag}>`);
    },
  );

  test.each(["strong", "em", "s", "h2", "blockquote", "code"])(
    "all text inside %s copies as plain text",
    (tag) => {
      const token = "native input";
      const view = mount(message(md(tag, token)));
      const result = across(view, token, token);
      expect(result?.plainText).toBe(token);
      expect(result?.html).not.toContain(`<${tag}>`);
    },
  );

  test("crossing a whole emphasis span retains its delimiters but a partial code span stays plain", () => {
    expect(plain(sample(), "native input", "launch_pane", 0, 6)).toBe(
      "**native input** and launch",
    );
  });

  test.each([
    ["text", one, 0, one.length, one, false],
    ["marker", "•", 0, one.length, `- ${one}`, true],
    ["partial item", "•", 0, 5, "- Watch", true],
    ["after marker", "•", 1, one.length, one, false],
  ] as const)(
    "a drag over the %s has the visible list marker only if crossed",
    (_case, begin, from, to, expected, marked) => {
      const result = across(sample(), begin, one, from, to);
      expect(result?.plainText).toBe(expected);
      expect(result?.html).not.toMatch(/<(ul|li)>/);
      if (marked) expect(result?.html).toContain(`<div>${expected}</div>`);
      else expect(result?.html).toContain(`<p>${one}</p>`);
    },
  );

  test("selecting the item container preserves the bullet", () => {
    const element = item("•", span(one));
    mount(message(list(null, element)));
    expect(contentOf(element)?.plainText).toBe(`- ${one}`);
  });

  test("a partial multi-item drag keeps the crossed bullets", () => {
    expect(plain(sample(), "•", two, 0, 4)).toBe(`- ${one}\n- Open`);
  });

  test("a drag starting inside one item only retains the following item's bullet", () => {
    expect(plain(sample(), one, two, 6)).toBe(`a file\n\n- ${two}`);
  });

  test("a drag starting at the second numbered bullet preserves its original number", () => {
    const view = mount(message(list(5, item("5.", span(one)), item("6.", span(two)))));
    expect(plain(view, "6.", two)).toBe(`6. ${two}`);
  });

  test("crossing nested code preserves the following number", () => {
    const view = mount(
      message(
        list(
          1,
          item("1.", span("Run it:"), codeBlock([span("cargo test")], "sh")),
          item("2.", span("Review output")),
        ),
      ),
    );
    const result = across(view, "Run it:", "Review output");
    expect(result?.plainText).toBe(
      ["Run it:", fenced("cargo test", "sh"), "2. Review output"].join("\n\n"),
    );
    expect(result?.html).toContain("<div>2. Review output</div>");
  });

  test("crossing a complete outer item retains both levels of list indentation", () => {
    const view = mount(
      message(list(null, item("•", span("Outer"), list(null, item("•", span("Inner")))))),
    );
    expect(plain(view, "•", "Inner")).toBe("- Outer\n    - Inner");
  });

  test("flattened rich list output keeps separate paragraphs", () => {
    const element = md("li", paragraph("Open the Pane"), paragraph("Inspect the cursor"));
    mount(message(list(null, element)));
    const clipboard = contentOf(element);
    expect(clipboard?.plainText).toBe("- Open the Pane\n\n    Inspect the cursor");
    expect(clipboard?.html).toMatch(
      /<div>-\s*Open the Pane\s*<br><br>Inspect the cursor\s*<\/div>/,
    );
  });

  test.each([
    [6, 10, "port"],
    [0, smallCode.length, smallCode],
  ] as const)("text within the fenced block has no new delimiters (%s–%s)", (from, to, result) => {
    const clipboard = across(sample(), smallCode, smallCode, from, to);
    expect(clipboard?.plainText).toBe(result);
    expect(clipboard?.html).not.toMatch(/<(code|pre)>/);
  });

  test("selecting the image wrapper retains its Markdown source", () => {
    const picture = box(previewImage());
    mount(message(graphic(picture)));
    expect(contentOf(picture)?.plainText).toBe(markdownImage);
  });
});

const top = "Before the code";
const bottom = "After the code";
const firstLine = "let cwd = 2;";
const nextLine = "  if (cwd) {";
const finalLine = "    verify();";
const code = [firstLine, nextLine, finalLine].join("\n");
function tokens(language: string | null = "typescript") {
  const pre = codeBlock(
    ["let", " cwd", " = 2;", "\n", "  if", " (cwd)", " {", "\n", finalLine].map(span),
    language,
  );
  pre.append(node("div", { "data-stoa-markdown-ignore": "true" }, span("Copy")));
  return pre;
}
function highlighted(language?: string | null) {
  const block = tokens(language);
  return { view: mount(message(paragraph(top), block, paragraph(bottom))), block };
}

describe("ranges drawn against syntax tokens", () => {
  test.each([
    { first: "let", last: " {", start: 0, end: 2, expected: [firstLine, nextLine].join("\n") },
    { first: " = 2;", last: " = 2;", start: 1, end: 5, expected: "= 2;" },
    { first: "let", last: " cwd", start: 1, end: 4, expected: "et cwd" },
    { first: " = 2;", last: "\n", start: 1, end: 1, expected: "= 2;" },
    { first: "let", last: "  if", start: 0, end: 2, expected: firstLine },
    { first: "let", last: "  if", start: 0, end: 4, expected: `${firstLine}\n  if` },
    { first: " cwd", last: "Copy", start: 0, end: 4, expected: code.slice(3) },
  ])(
    "copies the rendered range '$first' to '$last' without adding delimiters or controls",
    ({ first, last, start, end, expected }) => {
      const { view } = highlighted();
      expect(plain(view, first, last, start, end)).toBe(expected);
    },
  );

  test.each(["typescript", null])(
    "rich clipboard text keeps multiline layout with language %s",
    (language) => {
      const { view } = highlighted(language);
      const result = across(view, "let", " {");
      const classes = language ? ' class="language-typescript"' : "";
      expect(result?.html).toBe(
        `<meta charset="utf-8"><pre><code${classes}>${firstLine}\n${nextLine}</code></pre>`,
      );
    },
  );

  test("a range limited to the copy control is not code", () => {
    expect(across(highlighted().view, "Copy", "Copy")).toBeNull();
  });

  test("a quote in the fence language is escaped in rich clipboard HTML", () => {
    const { view } = highlighted('ts" title="unsafe');
    const result = across(view, "let", " {");
    expect(result?.html).toContain('class="language-ts&quot; title=&quot;unsafe"');
    expect(result?.html).not.toContain('title="unsafe"');
  });

  test("selecting the complete code element copies unfenced text", () => {
    const { block } = highlighted();
    const codeElement = block.firstElementChild;
    if (!codeElement) throw new Error("Missing Code node");
    expect(contentOf(codeElement)?.plainText).toBe(code);
  });

  test.each([
    { first: top, last: finalLine, from: top.length, to: finalLine.length },
    { first: "let", last: bottom, from: 0, to: 0 },
  ])(
    "merely touching adjacent $first / $last does not add a fence",
    ({ first, last, from, to }) => {
      expect(plain(highlighted().view, first, last, from, to)).toBe(code);
    },
  );

  test("merely reaching a different row of the same message still selects code only", () => {
    const view = transcript([{ id: "build", blocks: [paragraph(top), tokens()] }]);
    expect(plain(view, top, finalLine, top.length)).toBe(code);
  });

  test("a selected preview next to code keeps its original source and the fence", () => {
    const { view, block } = highlighted();
    block.before(md("p", graphic(previewImage())));
    expect(plain(view, top, finalLine, top.length)).toBe(
      `${markdownImage}\n\n${fenced(code, "typescript")}`,
    );
  });

  test("crossing a whole code block into prose retains its fence", () => {
    expect(plain(highlighted().view, "let", bottom)).toBe(
      `${fenced(code, "typescript")}\n\n${bottom}`,
    );
  });

  test("a partial code suffix keeps indentation when the range continues through prose", () => {
    const result = plain(highlighted().view, " cwd", bottom, 1);
    const partial = code.slice(4);
    expect(result).toBe(`${fenced(partial, "typescript")}\n\n${bottom}`);
  });

  test("partial code after a quote keeps both the quote marker and the code's lines", () => {
    const { view, block } = highlighted();
    block.before(md("blockquote", "From the Host"));
    const partial = `${firstLine}\n  if (cwd)`;
    expect(plain(view, "From the Host", " (cwd)")).toBe(
      `> From the Host\n\n${fenced(partial, "typescript")}`,
    );
  });

  test("a code fence inside a selected numbered item keeps its four-space indentation", () => {
    const view = mount(message(list(1, item("1.", paragraph("Build the workspace"), tokens()))));
    const lines = fenced(`${firstLine}\n  if (cwd)`, "typescript").split("\n");
    expect(plain(view, "1.", " (cwd)")).toBe(
      `1. Build the workspace\n\n${lines.map((line) => `    ${line}`).join("\n")}`,
    );
  });
});

describe("semantic HTML from the Web renderer", () => {
  test("a partial semantic strong element has no rich or Markdown emphasis", () => {
    const root = mount(message(node("p", {}, "Ask ", node("strong", {}, "the Host"), " now")));
    const result = across(root, "the Host", "the Host", 4, 8);
    expect(result?.plainText).toBe("Host");
    expect(result?.html).not.toContain("<strong>");
  });

  test("native numbered lists retain their original start", () => {
    const list = node(
      "ol",
      { start: "3" },
      node("li", {}, "File number three"),
      node("li", {}, "File number four"),
    );
    mount(message(list));
    const content = contentOf(list);
    expect(content?.plainText).toContain("3. File number three");
    expect(content?.plainText).toContain("4. File number four");
  });

  test("a line break in a table cell copies as <br>, keeping the row on one line", () => {
    const table = node(
      "table",
      {},
      node("thead", {}, node("tr", {}, node("th", {}, "a"), node("th", {}, "b"))),
      node(
        "tbody",
        {},
        node("tr", {}, node("td", {}, "one", node("br", {}), "two"), node("td", {}, "2")),
      ),
    );
    mount(message(table));
    const content = contentOf(table);
    expect(content?.plainText).toBe("| a | b |\n| --- | --- |\n| one<br>two | 2 |");
    expect(content?.html).toMatch(/<td>one<br>\s*two<\/td>/);
  });

  test("a selection inside semantic inline code preserves special characters literally", () => {
    const view = mount(message(node("p", {}, "Run ", node("code", {}, "resolve_file"), " next")));
    expect(plain(view, "resolve_file", "resolve_file")).toBe("resolve_file");
  });

  test("workspace images copy the saved reference instead of the browser preview URL", () => {
    const image = node("img", { src: "blob:preview", alt: "chart" });
    mount(
      message(
        node(
          "div",
          {
            "data-stoa-markdown-image-sources": JSON.stringify({
              "blob:preview": "ui/graph.png",
            }),
          },
          image,
        ),
      ),
    );
    const range = document.createRange();
    range.selectNode(image);
    expect(copy(range)?.plainText).toBe("![chart](ui/graph.png)");
  });
});
