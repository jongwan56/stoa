// @vitest-environment jsdom
import { computed, signal } from "@stoa/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, settle, texts } from "../test-kit";
import { type DocumentLinks, type LinkPressEvent, MarkdownDocument } from "./document";
import type { LinkRecognition } from "./tree";

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Drawn {
  root: HTMLElement;
  pressed: (LinkPressEvent & { target?: string })[];
  opened: { url: string; altText: string }[];
  write(markdown: string): void;
}

/** Draws `markdown` as an answer does and keeps what its links and images were asked to do. */
function draw(
  markdown: string,
  options: {
    muted?: boolean;
    recognition?: LinkRecognition;
    selectable?: boolean;
    streaming?: () => boolean;
  } = {},
): Drawn {
  const text = signal(markdown);
  const pressed: Drawn["pressed"] = [];
  const opened: Drawn["opened"] = [];
  const links: DocumentLinks = {
    press: (event, target) => pressed.push(target ? { ...event, target } : event),
    // A web link offers one choice, another app's address leads nowhere, and the rest keep the
    // page's own menu.
    view: (url) =>
      /^https?:/.test(url)
        ? {
            inert: false,
            menu: () => (
              <button
                type="button"
                role="menuitem"
                onClick={() => pressed.push({ url, sourceType: "markdown", target: "external" })}
              >
                외부 브라우저에서 열기
              </button>
            ),
          }
        : { inert: /^[a-z]+:\/\//.test(url), menu: null },
    file: (url) => ({ path: () => (url.startsWith("/") ? url : null), hover: () => {} }),
  };
  const { container } = mountView(
    () => (
      <MarkdownDocument
        markdown={text}
        linkRecognition={() => options.recognition ?? {}}
        muted={() => options.muted ?? false}
        selectable={() => options.selectable ?? true}
        streaming={options.streaming ?? (() => false)}
        links={links}
        onImagePress={(event) => opened.push(event)}
      />
    ),
    null,
  );
  return { root: container, pressed, opened, write: (next) => text.set(next) };
}

function one(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
}
const classes = (element: Element) => element.className.split(/\s+/);

describe("elements", () => {
  it("draws prose in Stoa's roles, with the gap between blocks and none after the last", () => {
    const { root } = draw("# Title\n\n### Part\n\n###### Small\n\nBody **bold** *it* ~~gone~~");
    expect(classes(one(root, "h1"))).toEqual([
      "text-heading",
      "font-semibold",
      "text-foreground",
      "mb-4",
    ]);
    expect(classes(one(root, "h3"))).toContain("text-draft");
    expect(classes(one(root, "h6"))).toEqual(
      expect.arrayContaining(["text-ui", "text-muted-foreground"]),
    );
    expect(classes(one(root, "p"))).toEqual(["text-ui", "text-foreground", "mb-0"]);
    expect(one(root, "strong").className).toBe("font-semibold");
    expect(one(root, "em").className).toBe("italic");
    expect(one(root, "s").className).toBe("line-through decoration-muted-foreground");
  });

  it("selects in Stoa's selection color unless selection is off, and mutes prose when asked", () => {
    const shown = draw("Text");
    expect(classes(one(shown.root, "div"))).toEqual(
      expect.arrayContaining(["selection:bg-(--selection)", "select-text"]),
    );
    const quiet = draw("Text", { muted: true, selectable: false });
    expect(classes(one(quiet.root, "div"))).toContain("select-none");
    expect(classes(one(quiet.root, "p"))).toContain("text-muted-foreground");
  });

  it("draws tables with a header fill, alternating rows and each column's alignment", () => {
    const { root } = draw("| L | C | R |\n| :- | :-: | -: |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |");
    expect(classes(one(root, "table"))).toEqual(
      expect.arrayContaining(["border-border", "text-foreground"]),
    );
    expect(classes(one(root, "th"))).toContain("bg-interactive-selected");
    expect([...root.querySelectorAll("tbody tr")].map((row) => row.className)).toEqual([
      "bg-surface",
      "bg-field",
    ]);
    expect([...root.querySelectorAll("th")].map((cell) => cell.style.textAlign)).toEqual([
      "left",
      "center",
      "right",
    ]);
  });

  it("breaks a cell's line at <br> and sizes an image beside a cell's text as a line", () => {
    const { root } = draw(
      "| a<br>b | c |\n| - | - |\n| ![ok](https://e.test/ok.svg) 통과 | `x<br>y` \\<br> |\n| ![shot](https://e.test/shot.png) | 2 |",
    );
    expect([...root.querySelectorAll("tr")].map((row) => row.children.length)).toEqual([2, 2, 2]);
    expect(one(root, "th").innerHTML.replace(/<!--.*?-->/g, "")).toBe("a<br>b");
    const [badge, shot] = [...root.querySelectorAll("img")];
    expect(classes(badge as Element)).toContain("h-lh");
    expect(classes(shot as Element)).toContain("h-80");
    expect(root.querySelectorAll("td")[1]?.textContent).toBe("x<br>y <br>");
  });

  it("names GitHub alerts in their tint and language, and tasks by their words", () => {
    const { root } = draw(
      [
        ...["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"].map((kind) => `> [!${kind}]\n> body`),
        "> plain quote",
        "- [x] 배포\n- [ ] 검토",
      ].join("\n\n"),
    );
    const alerts = [...root.querySelectorAll<HTMLElement>("[style*='--admonition']")];
    expect(alerts.map((alert) => alert.style.getPropertyValue("--admonition"))).toEqual([
      "var(--focus)",
      "var(--success)",
      "var(--status-merged)",
      "var(--warning)",
      "var(--danger)",
    ]);
    expect(alerts.map((alert) => alert.firstElementChild?.textContent)).toEqual([
      "참고",
      "팁",
      "중요",
      "경고",
      "주의",
    ]);
    expect(classes(one(root, "blockquote"))).toEqual(
      expect.arrayContaining(["bg-field", "border-interactive-selected", "text-foreground/80"]),
    );
    const marks = [...root.querySelectorAll('[role="checkbox"]')];
    expect(marks.map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "할 일: 배포",
      "할 일: 검토",
    ]);
    expect(marks.map((mark) => mark.getAttribute("data-stoa-markdown-checked"))).toEqual([
      "true",
      "false",
    ]);
    expect(classes(marks[0]?.parentElement as Element)).toContain("text-muted-foreground");
    expect(classes(one(root, "ul"))).toContain("ps-0");
  });

  it("keeps list markers out of a selection and nests lists under their item", () => {
    const { root } = draw("3. three\n4. four\n   - under");
    expect(one(root, "ol").getAttribute("start")).toBe("3");
    const items = [...root.querySelectorAll("ol > li")];
    expect(classes(items[0] as Element)).toEqual(
      expect.arrayContaining(["select-none", "[&>*]:select-text"]),
    );
    expect(classes(items[1] as Element)).toContain("mt-1");
    expect(classes(one(root, "li ul"))).toEqual(expect.arrayContaining(["mt-1", "mb-0", "ps-6"]));
  });

  it("draws inline code in the code face, left to right", () => {
    const { root } = draw("Run `npm test` and [`npm ci`](https://npm.test)");
    const [plain, linked] = [...root.querySelectorAll("code")];
    expect(classes(plain as Element)).toEqual(
      expect.arrayContaining(["font-(family-name:--font-code)", "text-code", "text-foreground"]),
    );
    expect(classes(linked as Element)).toContain("text-inherit");
    expect((plain as HTMLElement).style.direction).toBe("ltr");
  });
});

describe("links", () => {
  it("shows the authored link hint and sends link presses with their source type", async () => {
    const recognition = { text: /src\/\w+\.ts/g, inlineCode: /^lib\/\w+\.rs$/ };
    const { root, pressed } = draw(
      '[**Docs** *here*](https://docs.test "Guide") src/app.ts `lib/run.rs`',
      {
        recognition,
      },
    );
    const anchors = [...root.querySelectorAll("a")];
    expect(anchors.map((anchor) => anchor.getAttribute("href"))).toEqual([
      "https://docs.test",
      "src/app.ts",
      "lib/run.rs",
    ]);
    anchors[0]?.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await vi.waitFor(() =>
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
        "Guide · https://docs.test",
      ),
    );
    expect(classes(anchors[0] as Element)).toContain("text-link");
    expect(one(root, "a strong").className).toBe("font-semibold");
    expect(one(root, "a em").className).toBe("italic");
    for (const anchor of anchors) {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      anchor.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    expect(pressed).toEqual([
      { url: "https://docs.test", sourceType: "markdown" },
      { url: "src/app.ts", sourceType: "text" },
      { url: "lib/run.rs", sourceType: "inline-code" },
    ]);
  });

  it("opens the menu its place offers, and draws a link that leads nowhere as text", async () => {
    const { root, pressed } = draw(
      "[Docs](https://docs.test) [Guide](guide.md) [Code](vscode://x)",
    );
    const [web, file, inert] = [...root.querySelectorAll("a")];
    const secondary = (anchor: Element | undefined) => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      anchor?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // Without a menu of its own the page keeps its menu.
    expect(file?.hasAttribute("data-app-context-menu")).toBe(false);
    expect(secondary(file)).toBe(false);
    expect(inert?.hasAttribute("href")).toBe(false);
    expect(classes(inert as Element)).not.toContain("text-link");
    expect(classes(inert as Element)).toEqual(
      expect.arrayContaining(["underline", "decoration-dotted", "decoration-muted-foreground"]),
    );
    inert?.click();
    expect(pressed).toEqual([]);
    expect(web?.hasAttribute("data-app-context-menu")).toBe(true);
    expect(secondary(web)).toBe(true);
    const item = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((entry) =>
        entry.textContent?.includes("외부 브라우저에서 열기"),
      );
      if (!found) throw new Error("no menu item");
      return found;
    });
    item.click();
    expect(pressed).toEqual([
      { url: "https://docs.test", sourceType: "markdown", target: "external" },
    ]);
  });
});

describe("images", () => {
  it("opens an image on its own line or inline, but not inside a link or a table", async () => {
    const { root, opened } = draw(
      [
        "![Chart](https://img.test/c.png)",
        "Icon ![](https://img.test/mark.png) here",
        "[![Badge](https://img.test/b.png)](https://ci.test)",
        "| ![Cell](https://img.test/t.png) |\n| - |\n| x |",
      ].join("\n\n"),
    );
    const [block, inline, linked, cell] = [...root.querySelectorAll("img")];
    expect(classes(block as Element)).toEqual(
      expect.arrayContaining(["block", "h-80", "object-contain", "cursor-zoom-in"]),
    );
    expect(classes(inline as Element)).toEqual(expect.arrayContaining(["inline", "h-lh"]));
    expect(inline?.getAttribute("alt")).toBe("mark");
    expect([linked, cell].map((image) => image?.getAttribute("role"))).toEqual([null, null]);

    (block as HTMLElement).click();
    (inline as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    (inline as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true }),
    );
    expect(opened).toEqual([
      { url: "https://img.test/c.png", altText: "Chart" },
      { url: "https://img.test/mark.png", altText: "" },
    ]);
  });

  it("names an image without words or a file name in the Pane's language", () => {
    const { root } = draw("![](https://img.test/)");
    expect(one(root, "img").getAttribute("alt")).toBe("이미지");
  });
});

describe("as an answer streams in", () => {
  it("keeps the elements of the blocks that did not change and moves the gap to the new last block", () => {
    const { root, write } = draw("# Plan\n\nFirst step");
    const heading = one(root, "h1");
    const paragraph = one(root, "p");
    const words = [...paragraph.childNodes].find((child) => child.nodeType === Node.TEXT_NODE);
    if (!words) throw new Error("Missing paragraph text");
    const selection = document.createRange();
    selection.setStart(words, 0);
    selection.setEnd(words, 5);
    expect(classes(paragraph)).toContain("mb-0");

    write("# Plan\n\nFirst step done");
    expect(one(root, "h1")).toBe(heading);
    expect(one(root, "p")).toBe(paragraph);
    expect(texts(root, "p")).toEqual(["First step done"]);

    write("# Plan\n\nFirst step done\n\n- next");
    expect(one(root, "h1")).toBe(heading);
    expect(one(root, "p")).toBe(paragraph);
    expect(classes(paragraph)).toContain("mb-4");
    expect(selection.toString()).toBe("First");
    expect(words.isConnected).toBe(true);
    expect(words.textContent).toBe("First step done");
    expect(texts(root, "li")).toEqual(["next"]);

    write("# Plan\n\nRevised");
    expect(words.textContent).toBe("Revised");
  });

  it("draws a block anew when what it is changes", () => {
    const { root, write } = draw("Title");
    write("Title\n===");
    expect(root.querySelector("p")).toBeNull();
    expect(texts(root, "h1")).toEqual(["Title"]);
  });
});

describe("fenced code", () => {
  it("shows its code in the code face and copies it without its trailing line breaks", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { root } = draw("```Python\nprint(1)\nprint(2)\n\n```");
    const block = one(root, '[data-stoa-markdown-tag="pre"]');
    expect(block.getAttribute("data-stoa-markdown-language")).toBe("Python");
    expect(one(block, '[data-stoa-markdown-tag="code"]').textContent).toBe("print(1)\nprint(2)\n");
    const copy = one(block, 'button[aria-label="코드 복사"]');
    copy.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith("print(1)\nprint(2)");
    expect(copy.getAttribute("aria-label")).toBe("복사됨");
  });

  it("keeps the line elements that read the same as the code streams in", () => {
    const streaming = signal(true);
    const { root, write } = draw("```ts\nconst a = 1;\n", { streaming });
    const code = one(root, '[data-stoa-markdown-tag="code"]');
    const first = code.firstElementChild;
    const firstText = first?.firstChild;
    expect(first).not.toBeNull();
    write("```ts\nconst a = 1;\nconst b = 2;\n");
    expect(code.textContent).toBe("const a = 1;\nconst b = 2;");
    expect(code.firstElementChild).toBe(first);
    expect(first?.firstChild).toBe(firstText);
    streaming.set(false);
    expect(code.firstElementChild).toBe(first);
    expect(first?.firstChild).toBe(firstText);
  });

  it("keeps selected token text when a streaming identifier grows on the same line", () => {
    const { root, write } = draw("```ts\nconst va", { streaming: () => true });
    const code = one(root, '[data-stoa-markdown-tag="code"]');
    const token = one(code, ".syn-definition").firstChild;
    if (!token) throw new Error("missing identifier");
    const range = document.createRange();
    range.selectNodeContents(token);
    write("```ts\nconst value = 1;");
    expect(code.textContent).toBe("const value = 1;");
    expect(range.startContainer).toBe(token);
    expect(range.toString()).toBe("va");
    write("```ts\nconst value");
    expect(code.textContent).toBe("const value");
    expect(range.toString()).toBe("va");
  });

  it.each(["selection", "find", "neither"])(
    "preserves live code nodes through completion (%s) and compacts a reopened answer",
    (mark) => {
      const registry = new Map<string, Set<Range>>();
      vi.stubGlobal("CSS", { highlights: registry });
      vi.stubGlobal("Highlight", class extends Set {});
      vi.stubGlobal(
        "StaticRange",
        class {
          constructor(init: StaticRangeInit) {
            Object.assign(this, init);
          }
        },
      );
      const streaming = signal(true);
      const { root, write } = draw("```ts\nconst one = 1;\n", { streaming });
      const code = one(root, '[data-stoa-markdown-tag="code"]');
      const keyword = one(code, ".syn-keyword").firstChild;
      if (!keyword) throw new Error("missing keyword");
      const range = document.createRange();
      range.selectNodeContents(keyword);
      if (mark === "find") registry.set("stoa-chat-find-test", new Set([range]));
      if (mark === "selection") {
        const selection = document.getSelection();
        if (!selection) throw new Error("missing selection");
        selection.removeAllRanges();
        selection.addRange(range);
      }
      write("```ts\nconst one = 1;\nconst two = 2;\n```");
      streaming.set(false);
      expect(code.textContent).toBe("const one = 1;\nconst two = 2;");
      expect(keyword.isConnected).toBe(true);
      expect(range.toString()).toBe("const");
      const reopened = draw("```ts\nconst one = 1;\nconst two = 2;\n```");
      expect(
        one(reopened.root, '[data-stoa-markdown-tag="code"]').querySelector(".syn-keyword"),
      ).toBeNull();
      expect(registry.get("syn-keyword")?.size).toBe(2);
      document.getSelection()?.removeAllRanges();
    },
  );

  it("shows a diagram's source as code until it is drawn, then the drawing", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const { root } = draw("```mermaid\ngraph TD\nA-->B\n```");
    expect(one(root, '[data-stoa-markdown-language="mermaid"]').textContent).toContain("A-->B");
    // Drawing loads the diagram renderer first, which a busy machine can take seconds to do.
    await vi.waitFor(() => expect(root.querySelector("iframe")).not.toBeNull(), {
      timeout: 10_000,
    });
    const frame = one(root, "iframe") as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    const viewport = one(root, '[data-testid="mermaid-viewport"]').parentElement as HTMLElement;
    expect(viewport.hasAttribute("inert")).toBe(true);

    const say = (data: unknown) =>
      window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));
    const sent = vi.spyOn(frame.contentWindow as Window, "postMessage");
    say({ type: "ready" });
    const request = sent.mock.calls[0]?.[0] as { revision: number; source: string };
    expect(request).toMatchObject({ type: "render", source: "graph TD\nA-->B\n", scheme: "light" });
    say({ ...request, type: "drawn", width: 200, height: 90 });
    expect(root.querySelector('[data-stoa-markdown-language="mermaid"]')).toBeNull();
    expect(viewport.hasAttribute("inert")).toBe(false);
    const canvas = one(root, '[data-testid="mermaid-viewport-canvas"]') as HTMLElement;
    expect(canvas.style.height).toBe("90px");
  });
});

it("reads text again only when link recognition really changes", () => {
  const pattern = signal<LinkRecognition>({ text: /x/g });
  const reads = vi.fn();
  mountView(() => {
    const recognition = computed(() => {
      reads();
      return pattern();
    });
    return (
      <MarkdownDocument
        markdown={() => "x y"}
        linkRecognition={recognition}
        muted={() => false}
        selectable={() => true}
        streaming={() => false}
        links={{
          press() {},
          view: () => ({ inert: false, menu: null }),
          file: () => ({ path: () => null, hover() {} }),
        }}
        onImagePress={() => {}}
      />
    );
  }, null);
  const before = document.querySelector("a");
  pattern.set({ text: /x/g });
  expect(document.querySelector("a")).toBe(before);
  pattern.set({ text: /y/g });
  expect(document.querySelector("a")?.textContent).toBe("y");
  expect(reads).toHaveBeenCalledTimes(3);
});
