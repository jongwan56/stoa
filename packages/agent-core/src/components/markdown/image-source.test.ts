import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveMarkdownFileDirectory,
  resolveMarkdownPreviewImageSource,
} from "@stoa/agent-core/markdown-paths";
import { readAnswerSource } from "@stoa/agent-core/markdown-source";
import { resolveAssistantImageSource } from "@stoa/agent-core/utils/assistant-image-source";
import { expect, test } from "vitest";

const workspaceRoot = "/workspace/checkout";
const markdownPath = "docs/案内/intro.md";

test.each([
  [`${workspaceRoot}/notes/setup.md`, `${workspaceRoot}/notes`],
  [markdownPath, `${workspaceRoot}/docs/案内`],
  ["~/downloads/reviews/scratch.md", "~/downloads/reviews"],
])("a local document at %s keeps its directory for preview links", (document, expected) => {
  expect(resolveMarkdownFileDirectory({ workspaceRoot, markdownPath: document })).toBe(expected);
});

test("a relative markdown document inside a home-rooted explorer keeps its directory", () => {
  expect(
    resolveMarkdownFileDirectory({
      workspaceRoot: "~/projects/handoff",
      markdownPath: "1-plan.md",
    }),
  ).toBe("~/projects/handoff");
  expect(
    resolveMarkdownFileDirectory({
      workspaceRoot: "~",
      markdownPath: "notes.md",
    }),
  ).toBe("~");
});

test("a chat image resolves from the same working folder as a file link", () => {
  expect(
    resolveMarkdownPreviewImageSource({
      source: "../reports/board.png?v=2",
      workspaceRoot,
      markdownPath: "",
    }),
  ).toBe("/workspace/reports/board.png");
});

test.each([
  ["./图.png", "docs/案内/图.png"],
  ["../../images/logo.png", "images/logo.png"],
  ["./figure%23r%3Fx.png?size=small#preview", "docs/案内/figure#r?x.png"],
] as const)("a document resolves %s against its parent", (source, expected) => {
  expect(resolveMarkdownPreviewImageSource({ workspaceRoot, markdownPath, source })).toBe(
    `${workspaceRoot}/${expected}`,
  );
});

test.each([
  "https://images.example.net/figure.png?mode=preview#page-one",
  "data:image/png;base64,AAAA",
  "/tmp/saved.png",
  "~/Pictures/figure.png",
])("a complete image location is preserved as %s", (source) => {
  expect(resolveMarkdownPreviewImageSource({ source, workspaceRoot, markdownPath })).toBe(source);
});

test.each([
  ["file:///tmp/chart%2520new.png", "/tmp/chart%20new.png"],
  ["file:///tmp/chart.png", "/tmp/chart.png"],
])(
  "a file URI becomes the equivalent Host location without a second decode",
  (source, expected) => {
    expect(resolveMarkdownPreviewImageSource({ source, workspaceRoot, markdownPath })).toBe(
      expected,
    );
  },
);

test.each([
  ["~/Downloads/manual/intro.md", "images/figure.png", "~/Downloads/manual/images/figure.png"],
  ["~/Downloads/manual/intro.md", "../figure.png", "~/Downloads/figure.png"],
  ["C:\\Projects\\wiki\\guide.md", "..\\pics\\preview.png", "C:/Projects/pics/preview.png"],
])("worktree-independent sources follow the document path %s", (document, source, expected) => {
  expect(resolveMarkdownPreviewImageSource({ source, workspaceRoot, markdownPath: document })).toBe(
    expected,
  );
});

test("markdown destinations with Unicode, spaces and encoded percent bytes read the expected local file", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "stoa-markdown-preview-"));
  try {
    const relative = "Release notes/서울/figure.png";
    const hosted = join(workspaceRoot, relative);
    const percent = join(workspaceRoot, "chart%20beta.png");
    await mkdir(dirname(hosted), { recursive: true });
    const original = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 11]);
    const literal = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 12]);
    await writeFile(hosted, original);
    await writeFile(percent, literal);

    for (const [destination, expected] of [
      [`<${hosted}>`, original],
      [encodeURI(hosted), original],
      [`<${relative}>`, original],
      [encodeURI(relative), original],
      [pathToFileURL(hosted).href, original],
      [`${workspaceRoot}/chart%2520beta.png`, literal],
    ] as const) {
      const source = readAnswerSource(`![preview](${destination})`).images[0]?.address ?? "";
      const parsed = resolveMarkdownPreviewImageSource({ source, markdownPath: "", workspaceRoot });
      const target = resolveAssistantImageSource({ source: parsed ?? "", workspaceRoot });
      expect(target?.kind).toBe("file_rpc");
      if (target?.kind !== "file_rpc") throw new Error(`Expected a Host read for ${destination}`);
      expect(await readFile(resolve(target.cwd, target.path))).toEqual(expected);
    }
  } finally {
    await rm(workspaceRoot, { recursive: true });
  }
});
