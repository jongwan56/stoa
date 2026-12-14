import { expect, test } from "vitest";
import { findHighlightRanges, toHighlightSegments } from "./highlighted-text-segments";

type Range = Parameters<typeof toHighlightSegments>[1][number];
const range = (start: number, length: number): Range => ({ start, length });

test.each([
  { label: "docs/report.md", ranges: [range(5, 6)], parts: ["docs/", "[report]", ".md"] },
  {
    label: "docs/report.md",
    ranges: [range(0, 4), range(12, 2)],
    parts: ["[docs]", "/report.", "[md]"],
  },
  { label: "report", ranges: [range(3, 30)], parts: ["rep", "[ort]"] },
  { label: "report", ranges: [range(30, 10)], parts: ["report"] },
  { label: "report", ranges: [range(0, 4), range(2, 4)], parts: ["[repo]", "[rt]"] },
  { label: "report", ranges: [], parts: ["report"] },
])("segmenting $label preserves the exact original characters", ({ label, ranges, parts }) => {
  const segments = toHighlightSegments(label, ranges);
  expect(segments.map(({ text }) => text).join("")).toBe(label);
  expect(segments.map(({ text, marked }) => (marked ? `[${text}]` : text))).toEqual(parts);
});

test.each(["View source", "SOURCE files", "docs/source", "source-index"])(
  "term highlighting is case-insensitive inside %s",
  (label) => {
    const parts = toHighlightSegments(label, findHighlightRanges("sour", label));
    expect(parts.filter(({ marked }) => marked).map(({ text }) => text.toLowerCase())).toEqual([
      "sour",
    ]);
  },
);

test.each([
  ["Ready to publish", "publish launch", false, ["publish"]],
  ["release", "releese", true, ["release"]],
  ["release", "releese", false, []],
  ["model-timeout", "modtim", false, ["mod", "tim"]],
  ["the tool logs and model output", "terminal", false, []],
  ["report", "rep report", false, ["report"]],
  ["report", "", false, []],
  ["report", "xyz", false, []],
] as const)("selection highlights %j for query %j", (label, query, typoTolerant, expected) => {
  const spans = findHighlightRanges(query, label, { typoTolerant });
  const marks = toHighlightSegments(label, spans).filter(({ marked }) => marked);
  expect(marks.map(({ text }) => text)).toEqual(expected);
});
