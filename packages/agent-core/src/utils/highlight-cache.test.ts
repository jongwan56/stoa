import { getLanguageForFile, loadLanguageForFile } from "@stoa/agent-core/highlight";
import { expect, test } from "vitest";
import {
  extensionFromPath,
  highlightToKeyedLines,
  MAX_HIGHLIGHT_CHARS,
  tokenizeToLines,
} from "./highlight-cache";

test.each([
  ["/work/ui/Editor.TSX", "tsx"],
  ["lib.v2/source.go", "go"],
  ["source.ts", "ts"],
  [null, null],
  [undefined, null],
  ["LICENSE", null],
  [".env", null],
  ["ends-with-a-dot.", null],
] as const)("the syntax resolver reads the usable extension in %j", (path, extension) => {
  expect(extensionFromPath(path)).toBe(extension);
});

test("editor and preview callers reuse token lines for identical syntax inputs", () => {
  const code = "const published = true;\nconst title = 'Report';";
  const tokens = tokenizeToLines(code, "ts");
  expect(tokens).toHaveLength(2);
  expect(tokens?.[0]).toContainEqual({ text: "const", style: "keyword" });
  expect(tokenizeToLines(code, "ts")).toBe(tokens);

  const keyed = highlightToKeyedLines(code, "ts");
  expect(keyed?.map(({ key }) => key)).toEqual(["line-0", "line-1"]);
  expect(keyed?.[0]?.tokens[0]?.key).toBe("0-0");
});

test("streamed fence revisions keep their highlighting and only the finished source is cached", () => {
  const source = "const streamedFence = 42;";
  const partial = tokenizeToLines(source, "ts", undefined, "transient");
  expect(partial?.[0]).toContainEqual({ text: "const", style: "keyword" });

  const finished = tokenizeToLines(source, "ts");
  expect(finished).toEqual(partial);
  expect(finished).not.toBe(partial);
  expect(tokenizeToLines(source, "ts")).toBe(finished);
});

test("loading a deferred language refreshes an already cached plain preview", async () => {
  const snippet = "pub fn report() {}";
  expect(getLanguageForFile("report.rs")).toBeNull();
  const unstyled = tokenizeToLines(snippet, "rs");
  expect(unstyled).toEqual([[{ text: snippet, style: null }]]);
  const language = await loadLanguageForFile("report.rs");
  expect(getLanguageForFile("another.rs")).toBe(language);
  const ready = tokenizeToLines(snippet, "rs");
  expect(ready).not.toBe(unstyled);
  expect(ready?.[0]).toContainEqual({ text: "pub", style: "keyword" });
});

test("the token service leaves absent, unsupported and over-budget syntax displayable", () => {
  expect(tokenizeToLines("raw", null)).toBeNull();
  expect(highlightToKeyedLines("raw", null)).toBeNull();
  expect(tokenizeToLines("first\nsecond", "unrecognized")).toEqual([
    [{ text: "first", style: null }],
    [{ text: "second", style: null }],
  ]);
  expect(tokenizeToLines("a".repeat(MAX_HIGHLIGHT_CHARS + 1), "ts")).toBeNull();
});
