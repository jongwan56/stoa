import { colorDiff, type DiffRow, diffTexts, readPatch } from "@stoa/agent-core/line-diff";
import { expect, test } from "vitest";

const shape = (rows: DiffRow[]) => rows.map(({ kind, sign, text }) => [kind, sign + text]);

test("an edit given as before and after keeps, removes and adds whole lines", () => {
  const rows = diffTexts("title\ndraft\nfooter", "title\napproved\nfooter");
  expect(shape(rows)).toEqual([
    ["kept", " title"],
    ["removed", "-draft"],
    ["added", "+approved"],
    ["kept", " footer"],
  ]);
  expect(diffTexts("", "")).toEqual([]);
});

test("a line rewritten in place marks the words the edit changed on both sides", () => {
  const [removed, added] = diffTexts("let retries = 3;", "let retries = 5;");
  expect(removed?.words).toEqual([
    { text: "let retries = ", changed: false },
    { text: "3", changed: true },
    { text: ";", changed: false },
  ]);
  expect(added?.words).toEqual([
    { text: "let retries = ", changed: false },
    { text: "5", changed: true },
    { text: ";", changed: false },
  ]);
  // Lines added without a removal before them have nothing to compare.
  expect(diffTexts("a", "a\nb").every((row) => !row.words)).toBe(true);
});

test("a one-file patch shows its hunks, without the header that repeats the file or a last empty line", () => {
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,3 +1,3 @@",
    " import { serve } from './serve';",
    "--- a comment line removed",
    "+serve(8080);",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  expect(shape(readPatch(patch))).toEqual([
    ["marker", "@@ -1,3 +1,3 @@"],
    ["kept", " import { serve } from './serve';"],
    ["removed", "--- a comment line removed"],
    ["added", "+serve(8080);"],
    ["marker", "\\ No newline at end of file"],
  ]);
});

test("a patch over several files keeps each file's heading", () => {
  const patch = ["docs/a.md", "src/b.ts"]
    .flatMap((path) => [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ])
    .join("\n");
  expect(shape(readPatch(patch)).filter(([kind]) => kind === "marker")).toEqual([
    ["marker", "diff --git a/docs/a.md b/docs/a.md"],
    ["marker", "@@ -1 +1 @@"],
    ["marker", "diff --git a/src/b.ts b/src/b.ts"],
    ["marker", "@@ -1 +1 @@"],
  ]);
});

test("a renamed file keeps its rename lines as markers", () => {
  const patch = [
    "diff --git a/old.md b/new.md",
    "rename from old.md",
    "rename to new.md",
    "@@ -1 +1 @@",
    "-rename from here",
    "+rename to there",
  ].join("\n");
  expect(shape(readPatch(patch))).toEqual([
    ["marker", "rename from old.md"],
    ["marker", "rename to new.md"],
    ["marker", "@@ -1 +1 @@"],
    ["removed", "-rename from here"],
    ["added", "+rename to there"],
  ]);
});

test("coloring keeps every line's text and leaves markers and unknown languages alone", () => {
  const rows = readPatch(["@@ -1 +1 @@", " const a = 1;", "-let b = 2;", "+let b = 3;"].join("\n"));
  const colored = colorDiff(rows, "/work/src/values.ts");
  expect(colored.map((row) => row.colors?.map((token) => token.text).join(""))).toEqual([
    undefined,
    "const a = 1;",
    "let b = 2;",
    "let b = 3;",
  ]);
  expect(colorDiff(rows, "/work/notes.unknown-language")).toBe(rows);
  expect(colorDiff(rows, null)).toBe(rows);
});
