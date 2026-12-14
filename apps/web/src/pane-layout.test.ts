import { describe, expect, test } from "vitest";

import type { LayoutNode } from "./generated/v3-mutation.schema";
import {
  movePaneToTarget,
  paneDropPlacement,
  paneIdsInLayout,
  paneLayoutRects,
  paneSplitHandles,
  resizePaneSplit,
  resizePaneSplitAtPoint,
} from "./pane-layout";

const nestedLayout: LayoutNode = {
  type: "split",
  axis: "horizontal",
  ratio: 4200,
  first: { type: "leaf", paneId: "pane-a" },
  second: {
    type: "split",
    axis: "vertical",
    ratio: 6100,
    first: { type: "leaf", paneId: "pane-b" },
    second: { type: "leaf", paneId: "pane-c" },
  },
};

describe("Pane layout movement", () => {
  test("collects Pane IDs in visual layout order", () => {
    expect(paneIdsInLayout(nestedLayout)).toEqual(["pane-a", "pane-b", "pane-c"]);
  });

  test("moves a Pane into the requested half and collapses its old split", () => {
    expect(movePaneToTarget(nestedLayout, "pane-a", "pane-c", "bottom")).toEqual({
      type: "split",
      axis: "vertical",
      ratio: 6100,
      first: { type: "leaf", paneId: "pane-b" },
      second: {
        type: "split",
        axis: "vertical",
        ratio: 5000,
        first: { type: "leaf", paneId: "pane-c" },
        second: { type: "leaf", paneId: "pane-a" },
      },
    });
  });

  test("supports all four target halves", () => {
    const twoPanes: LayoutNode = {
      type: "split",
      axis: "horizontal",
      ratio: 3000,
      first: { type: "leaf", paneId: "pane-a" },
      second: { type: "leaf", paneId: "pane-b" },
    };
    expect(movePaneToTarget(twoPanes, "pane-a", "pane-b", "left")).toEqual({
      type: "split",
      axis: "horizontal",
      ratio: 5000,
      first: { type: "leaf", paneId: "pane-a" },
      second: { type: "leaf", paneId: "pane-b" },
    });
    expect(movePaneToTarget(twoPanes, "pane-a", "pane-b", "right")).toEqual({
      type: "split",
      axis: "horizontal",
      ratio: 5000,
      first: { type: "leaf", paneId: "pane-b" },
      second: { type: "leaf", paneId: "pane-a" },
    });
    expect(movePaneToTarget(twoPanes, "pane-a", "pane-b", "top")).toEqual({
      type: "split",
      axis: "vertical",
      ratio: 5000,
      first: { type: "leaf", paneId: "pane-a" },
      second: { type: "leaf", paneId: "pane-b" },
    });
    expect(movePaneToTarget(twoPanes, "pane-a", "pane-b", "bottom")).toEqual({
      type: "split",
      axis: "vertical",
      ratio: 5000,
      first: { type: "leaf", paneId: "pane-b" },
      second: { type: "leaf", paneId: "pane-a" },
    });
  });

  test("does not change layout for self or unknown targets", () => {
    expect(movePaneToTarget(nestedLayout, "pane-a", "pane-a", "left")).toBe(nestedLayout);
    expect(movePaneToTarget(nestedLayout, "pane-a", "missing", "left")).toBe(nestedLayout);
  });

  test("chooses the dominant target half", () => {
    const rect = { left: 100, top: 100, width: 400, height: 200 };
    expect(paneDropPlacement(rect, { x: 110, y: 195 })).toBe("left");
    expect(paneDropPlacement(rect, { x: 490, y: 205 })).toBe("right");
    expect(paneDropPlacement(rect, { x: 295, y: 105 })).toBe("top");
    expect(paneDropPlacement(rect, { x: 305, y: 295 })).toBe("bottom");
  });

  test("flattens nested splits into stable Pane rectangles with fixed gaps", () => {
    expect(paneLayoutRects(nestedLayout)).toEqual({
      "pane-a": {
        left: "0%",
        top: "0%",
        width: "calc(42% - 3.36px)",
        height: "100%",
      },
      "pane-b": {
        left: "calc(42% + 4.64px)",
        top: "0%",
        width: "calc(58% - 4.64px)",
        height: "calc(61% - 4.88px)",
      },
      "pane-c": {
        left: "calc(42% + 4.64px)",
        top: "calc(61% + 3.12px)",
        width: "calc(58% - 4.64px)",
        height: "calc(39% - 3.12px)",
      },
    });
  });

  test("describes every nested split boundary using stable tree paths", () => {
    expect(paneSplitHandles(nestedLayout)).toEqual([
      {
        axis: "horizontal",
        path: [],
        ratio: 4200,
        left: "42%",
        top: "0%",
        width: "0px",
        height: "100%",
      },
      {
        axis: "vertical",
        path: ["second"],
        ratio: 6100,
        left: "calc(42% + 4.64px)",
        top: "61%",
        width: "calc(58% - 4.64px)",
        height: "0px",
      },
    ]);
  });

  test("resizes only the split at the requested path", () => {
    expect(resizePaneSplit(nestedLayout, ["second"], 7300)).toEqual({
      ...nestedLayout,
      second: { ...nestedLayout.second, ratio: 7300 },
    });
    expect(resizePaneSplit(nestedLayout, [], 9999)).toEqual({ ...nestedLayout, ratio: 9000 });
    expect(resizePaneSplit(nestedLayout, ["first"], 5000)).toBe(nestedLayout);
  });

  test("converts pointer movement to a constrained split ratio", () => {
    const twoPanes: LayoutNode = {
      type: "split",
      axis: "horizontal",
      ratio: 5000,
      first: { type: "leaf", paneId: "pane-a" },
      second: { type: "leaf", paneId: "pane-b" },
    };
    expect(
      resizePaneSplitAtPoint(twoPanes, [], { width: 1_000, height: 600 }, { x: 680, y: 0 }),
    ).toMatchObject({ ratio: 6800 });
    expect(
      resizePaneSplitAtPoint(twoPanes, [], { width: 1_000, height: 600 }, { x: 50, y: 0 }),
    ).toMatchObject({ ratio: 1613 });
  });

  test("snaps near an equal split and releases outside the magnetic range", () => {
    const twoPanes: LayoutNode = {
      type: "split",
      axis: "horizontal",
      ratio: 4200,
      first: { type: "leaf", paneId: "pane-a" },
      second: { type: "leaf", paneId: "pane-b" },
    };
    expect(
      resizePaneSplitAtPoint(twoPanes, [], { width: 1_000, height: 600 }, { x: 519, y: 0 }),
    ).toMatchObject({ ratio: 5000 });
    expect(
      resizePaneSplitAtPoint(twoPanes, [], { width: 1_000, height: 600 }, { x: 521, y: 0 }),
    ).toMatchObject({ ratio: 5210 });
  });
});
