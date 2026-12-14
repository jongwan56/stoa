import { expect, test } from "vitest";
import { createRowHeights, laneOffsets, rowsToDraw } from "./virtual-list";

test("a drawn height counts only at the width it was drawn at", () => {
  const heights = createRowHeights();
  expect(heights.set("answer", 800, 320)).toBe(true);
  expect(heights.set("answer", 800, 320)).toBe(false);
  expect(heights.get("answer", 800)).toBe(320);
  expect(heights.get("answer", 400)).toBeUndefined();
  expect(heights.set("answer", 400, 610)).toBe(true);
  expect(heights.get("answer", 800)).toBeUndefined();
});

test("rows start where the ones above them end, and the lane ends after the last", () => {
  expect(laneOffsets([40, 96, 220])).toEqual([0, 40, 136, 356]);
  expect(laneOffsets([])).toEqual([0]);
});

test("the rows in view are drawn with some beyond each edge", () => {
  const offsets = laneOffsets(Array.from({ length: 100 }, () => 50));
  // Rows 20 to 29 fill [1000, 1500).
  expect(rowsToDraw({ offsets, top: 1000, height: 500, overscan: 0 })).toEqual([
    20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
  ]);
  expect(rowsToDraw({ offsets, top: 1010, height: 500, overscan: 2 })).toEqual([
    18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
  ]);
  expect(rowsToDraw({ offsets, top: -300, height: 400, overscan: 1 })).toEqual([0, 1, 2]);
  expect(rowsToDraw({ offsets, top: 9000, height: 500, overscan: 1 })).toEqual([98, 99]);
});

test("pinned rows are drawn wherever they are, in order", () => {
  const offsets = laneOffsets(Array.from({ length: 100 }, () => 50));
  expect(
    rowsToDraw({ offsets, top: 1000, height: 100, overscan: 0, pinned: [90, 3, -1, 400] }),
  ).toEqual([3, 20, 21, 90]);
  expect(rowsToDraw({ offsets: [0], top: 0, height: 100, overscan: 8, pinned: [0] })).toEqual([]);
});
