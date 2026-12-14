import {
  computeOverlayScrollbarGeometry,
  scrollOffsetFromThumbDrag,
} from "@stoa/agent-core/scrollbar-layout";
import { expect, test } from "vitest";

test.each([120, 400])("a 400px view needs no scroll thumb for %dpx of content", (contentSize) => {
  const geometry = computeOverlayScrollbarGeometry({ viewportSize: 400, contentSize, offset: 0 });
  expect(Object.values(geometry)).toEqual([false, 0, 0, 0, 0]);
});

test("dragging a proportional thumb follows the page range in both directions", () => {
  const geometry = computeOverlayScrollbarGeometry({
    viewportSize: 400,
    contentSize: 1600,
    offset: 300,
  });
  expect(geometry).toEqual({
    isVisible: true,
    maxScrollOffset: 1200,
    thumbSize: 100,
    thumbOffset: 75,
    maxThumbOffset: 300,
  });
  const drag = (dragDelta: number) =>
    scrollOffsetFromThumbDrag({
      startOffset: 300,
      dragDelta,
      maxThumbOffset: geometry.maxThumbOffset,
      maxScrollOffset: geometry.maxScrollOffset,
    });
  expect([-150, -30, 0, 40, 1000].map(drag)).toEqual([0, 180, 300, 460, 1200]);
});
