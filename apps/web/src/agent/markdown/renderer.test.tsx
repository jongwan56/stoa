// @vitest-environment jsdom
import type { PaneLinks } from "@stoa/agent-core/document-links";
import type { InlinePathTarget } from "@stoa/agent-core/path-links";
import {
  type ConfirmDialogRequest,
  registerConfirmDialogPresenter,
} from "@stoa/agent-core/utils/confirm-dialog";
import { expect, it, vi } from "vitest";
import { configureHostPreview, registerPaneDaemon } from "../../host-preview";
import { ScrollableCodeSurface } from "../code/scrollable-code-surface";
import { unviewableFile } from "../files/unviewable-files";
import { mountView } from "../test-kit";
import { Markdown, type MarkdownProps } from "./renderer";

function linkContext(opened: InlinePathTarget[]): PaneLinks {
  return {
    scope: () => ({
      serverId: "stoa:pane-1",
      workspaceRoot: "/work",
      openFile: (target) => opened.push(target),
    }),
  };
}

function show(text: string, extra: Partial<MarkdownProps> = {}) {
  const opened: InlinePathTarget[] = [];
  const images: string[] = [];
  const inserted: string[] = [];
  const view = mountView(Markdown, {
    text,
    links: linkContext(opened),
    commands: { names: new Set(["review"]), insert: (command) => inserted.push(command) },
    openImage: (url) => images.push(url),
    ...extra,
  });
  return { ...view, opened, images, inserted };
}

const anchor = (root: ParentNode, name: string) =>
  [...root.querySelectorAll("a")].find((link) => link.textContent === name) as HTMLElement;

it("puts an offered command in the Composer and opens a workspace file in a file Pane", async () => {
  const { container, opened, inserted } = show(
    "Run `/review`, then read [the notes](/work/docs/notes.md:4:2-6:3) or `/review`d.",
  );
  anchor(container, "/review").click();
  expect(inserted).toEqual(["/review"]);

  anchor(container, "the notes").click();
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  expect(opened[0]).toMatchObject({ path: "/work/docs/notes.md", lineStart: 4, lineEnd: 6 });
  // The tooltip retains the written coordinates, including the columns.
  anchor(container, "the notes").dispatchEvent(
    new PointerEvent("pointerenter", { pointerType: "mouse" }),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      "docs/notes.md:4:2-6:3",
    ),
  );
});

it("offers what each kind of link can do in its context menu", async () => {
  const writes: string[] = [];
  vi.stubGlobal("navigator", {
    ...navigator,
    clipboard: { writeText: async (value: string) => writes.push(value) },
  });
  const menu = async (name: string) => {
    const link = anchor(container, name);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    if (!event.defaultPrevented) return null;
    const items = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      if (!found.length) throw new Error("no menu");
      return found;
    });
    const labels = items.map((item) => item.textContent?.trim());
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="menuitem"]')).toBeNull());
    return { labels, items };
  };
  const { container } = show(
    "[Docs](https://docs.test) [notes](/work/docs/notes.md) [page](/work/site/index.html) [mail](mailto:a@b.test) [Code](vscode://file/x)",
  );
  // A browser keeps its own menu for web and mail links.
  expect(await menu("Docs")).toBeNull();
  expect(await menu("mail")).toBeNull();
  expect((await menu("notes"))?.labels).toEqual(["Stoa에서 열기", "경로 복사"]);
  const code = anchor(container, "Code");
  expect(code.hasAttribute("href")).toBe(false);
  const copied = await menu("Code");
  expect(copied?.labels).toEqual(["외부 앱에서 열기", "Stoa에서 열기", "링크 복사"]);
  const copyPath = (await menu("notes"))?.items.at(-1);
  copyPath?.click();
  await vi.waitFor(() => expect(writes).toEqual(["/work/docs/notes.md"]));

  // A device with browser Panes on the Host's own computer.
  const stopPane = registerPaneDaemon("stoa:pane-1", () => "host-1", "pane-1");
  const stopConfig = configureHostPreview({
    previewEnabled: () => true,
    browserPanes: () => true,
    linkTarget: () => "pane",
    localDaemonId: () => "host-1",
    fileManager: (daemonId) => (daemonId === "host-1" ? "Finder" : null),
    openPane: () => false,
    openWebPane: () => false,
    onError: () => {},
  });
  try {
    expect((await menu("Docs"))?.labels).toEqual([
      "Stoa 브라우저 패널에서 열기",
      "외부 브라우저에서 열기",
      "링크 복사",
    ]);
    expect((await menu("page"))?.labels).toEqual([
      "Stoa 브라우저 패널에서 열기",
      "소스 열기",
      "기본 앱으로 열기",
      "Finder에서 보기",
      "경로 복사",
    ]);
  } finally {
    stopConfig();
    stopPane();
    vi.unstubAllGlobals();
  }
});

it("asks before a file Stoa cannot show, instead of opening a Pane with nothing in it", async () => {
  expect(["a/clip.MKV", "deck.pptx", "x.tar.gz"].every(unviewableFile)).toBe(true);
  expect(
    ["notes.md", "Makefile", "server.log", ".zip", "src/app.ts", "clip.mp4", "song.mp3"].some(
      unviewableFile,
    ),
  ).toBe(false);
  const asked: ConfirmDialogRequest[] = [];
  const stopAsking = registerConfirmDialogPresenter(async (request) => {
    asked.push(request);
    return false;
  });
  const toast = { show: () => () => {}, error: () => {} } as never;
  const { container, opened } = show("[clip](/work/clip.mkv) [notes](/work/notes.md)", {
    links: {
      scope: () => ({
        serverId: "stoa:pane-1",
        workspaceRoot: "/work",
        toast,
        openFile: (target) => opened.push(target),
      }),
    },
  });
  try {
    anchor(container, "clip").click();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatchObject({
      title: "Stoa에서 미리 볼 수 없는 파일입니다",
      message: '"clip.mkv" 파일을 다운로드할까요?',
      confirmLabel: "다운로드",
    });
    const stopPane = registerPaneDaemon("stoa:pane-1", () => "host-1", "pane-1");
    const stopConfig = configureHostPreview({
      previewEnabled: () => true,
      browserPanes: () => false,
      linkTarget: () => "pane",
      localDaemonId: () => "host-1",
      fileManager: () => "Finder",
      openPane: () => false,
      openWebPane: () => false,
      onError: () => {},
    });
    try {
      anchor(container, "clip").click();
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(asked[1]).toMatchObject({ confirmLabel: "기본 앱으로 열기" });
    } finally {
      stopConfig();
      stopPane();
    }
    anchor(container, "notes").click();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]?.path).toBe("/work/notes.md");
    expect(asked).toHaveLength(2);
  } finally {
    stopAsking();
  }
});

it("shows an image larger on a press, but not while it still loads", () => {
  const { container, images } = show("![Chart](https://img.test/chart.png)");
  const image = container.querySelector("img") as HTMLImageElement;
  // The web image has not decoded in this document, so it holds its place blank.
  expect(image.src.startsWith("data:image/png;base64,")).toBe(true);
  image.click();
  expect(images).toEqual([]);
});

it("mutes its prose only on a compact surface, and copies the images it shows", () => {
  const plain = show("Words", { muted: true });
  expect(plain.container.querySelector("p")?.className).toContain("text-foreground");
  const quiet = show("Words", { muted: true, compact: true });
  expect(quiet.container.querySelector("p")?.className).toContain("text-muted-foreground");
  expect(
    quiet.container
      .querySelector("[data-stoa-markdown-image-sources]")
      ?.getAttribute("data-stoa-markdown-image-sources"),
  ).toBe("{}");
});

it("redraws an answer as its text arrives", () => {
  const { container, props } = show("First");
  const paragraph = container.querySelector("p");
  props.set({ ...props(), text: "First words" });
  expect(container.querySelector("p")).toBe(paragraph);
  expect(paragraph?.textContent).toBe("First words");
});

it.each(["objective-c", "objc"])(
  "colors a %s fence with the Objective-C grammar",
  async (language) => {
    const { container } = show(`\`\`\`${language}\n@interface Example : NSObject\n@end\n\`\`\``, {
      streaming: true,
    });
    await vi.waitFor(() =>
      expect(
        [...container.querySelectorAll(".syn-keyword")].map((span) => span.textContent),
      ).toEqual(["@interface", "@end"]),
    );
  },
);

it("shows code on a card, a line per line, scrolling sideways unless it wraps", () => {
  const { container, props } = mountView(ScrollableCodeSurface, {
    text: "one\n\nthree",
    fill: "surface0",
    maxHeight: 240,
    testID: "preview",
  });
  const card = container.querySelector('[data-testid="preview"]') as HTMLElement;
  expect(card.className).toBe(
    "flex min-h-0 shrink flex-col overflow-hidden bg-surface rounded-md border border-border",
  );
  expect((card.firstElementChild as HTMLElement).style.maxHeight).toBe("240px");
  const lines = () => [...card.querySelectorAll("[data-pmono] > [data-pmono]")];
  expect(lines().map((line) => line.textContent)).toEqual(["one", "​", "three"]);
  expect(card.querySelector(".overflow-x-auto")).not.toBeNull();
  expect(lines()[0]?.className).toContain("whitespace-pre");

  props.set({ ...props(), horizontal: false, selectable: false });
  expect(card.querySelector(".overflow-x-auto")).toBeNull();
  expect(lines()[0]?.className).toContain("whitespace-pre-wrap");
  expect(lines()[0]?.className).toContain("select-none");
});

it("follows encoded headings locally and in another Markdown file without reading on hover", async () => {
  const openFile = vi.fn();
  const readFile = vi.fn(async () => ({
    path: "/other/guide.md",
    mime: "text/markdown",
    size: 40,
    modifiedAt: "",
    kind: "text" as const,
    bytes: new TextEncoder().encode("# Intro\n\n## 설치 **안내**\n\n## 설치 안내"),
  }));
  const { container } = show(
    "## 설치 안내\n\n[here](#%EC%84%A4%EC%B9%98-안내) [there](../other/guide.md#설치-안내-1)",
    {
      links: {
        scope: () => ({
          workspaceRoot: "/work",
          openFile,
          client: { readFile, getDirectorySuggestions: vi.fn() },
        }),
      },
    },
  );
  const heading = container.querySelector("h2");
  if (!heading) throw new Error("Heading missing");
  heading.scrollIntoView = vi.fn();
  expect(anchor(container, "here").hasAttribute("href")).toBe(false);
  anchor(container, "here").click();
  expect(heading.scrollIntoView).toHaveBeenCalledOnce();
  anchor(container, "there").dispatchEvent(
    new PointerEvent("pointerenter", { pointerType: "mouse" }),
  );
  expect(readFile).not.toHaveBeenCalled();
  anchor(container, "there").click();
  await vi.waitFor(() =>
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/other/guide.md", lineStart: 5 }),
      true,
    ),
  );
});
