import { splitFrontMatter } from "@stoa/agent-core/preview-content";
import { expect, test } from "vitest";

const doc = "# Native previews\n\nRender this body as Markdown.\n";

function frontMatter(lines: readonly string[]) {
  return ["---", ...lines, "---", doc].join("\n");
}

test("file previews show useful YAML metadata separately from the document", () => {
  const source = frontMatter([
    "title: Working notes",
    "tags: [draft, docs]",
    "meta:",
    "  revision: 3",
    "  approved: false",
  ]);
  expect(splitFrontMatter(source)).toEqual({
    frontMatter: [
      { key: "title", value: "Working notes" },
      { key: "tags", value: "draft, docs" },
      { key: "meta", value: "revision: 3\napproved: false" },
    ],
    body: doc,
  });
});

test.each([
  frontMatter(["unclosed: [first"]),
  frontMatter(["shared: &z value", `many: [${Array(102).fill("*z").join(", ")}]`]),
  ["An introduction", "", "---", "", doc].join("\n"),
])("non-metadata or invalid YAML leaves the original file content visible", (source) => {
  expect(splitFrontMatter(source)).toEqual({ frontMatter: [], body: source });
});
